import { msg } from '@lingui/core/macro';
import { validateConditionalUpdatePayload } from 'src/engine/api/common/common-query-runners/utils/validate-conditional-update-payload.util';
import { QUERY_MAX_RECORDS } from 'twenty-shared/constants';
import {
  FieldMetadataType,
  type ObjectsPermissions,
} from 'twenty-shared/types';
import { isDefined } from 'twenty-shared/utils';
import {
  UpdateQueryBuilder,
  type EntityTarget,
  type ObjectLiteral,
  type UpdateResult,
} from 'typeorm';
import { type QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity';
import { type WhereClause } from 'typeorm/query-builder/WhereClause';

import { type FeatureFlagMap } from 'src/engine/core-modules/feature-flag/interfaces/feature-flag-map.interface';
import { type WorkspaceInternalContext } from 'src/engine/twenty-orm/interfaces/workspace-internal-context.interface';

import { DatabaseEventAction } from 'src/engine/api/graphql/graphql-query-runner/enums/database-event-action';
import { getFlatFieldsFromFlatObjectMetadata } from 'src/engine/api/graphql/workspace-schema-builder/utils/get-flat-fields-for-flat-object-metadata.util';
import { buildActorFromAuthContext } from 'src/engine/core-modules/actor/utils/build-actor-from-auth-context.util';
import { type WorkspaceAuthContext } from 'src/engine/core-modules/auth/types/workspace-auth-context.type';
import { type QueryDeepPartialEntityWithNestedRelationFields } from 'src/engine/twenty-orm/entity-manager/types/query-deep-partial-entity-with-nested-relation-fields.type';
import { type RelationConnectQueryConfig } from 'src/engine/twenty-orm/entity-manager/types/relation-connect-query-config.type';
import { type RelationDisconnectQueryFieldsByEntityIndex } from 'src/engine/twenty-orm/entity-manager/types/relation-nested-query-fields-by-entity-index.type';
import { type WorkspaceEntityManager } from 'src/engine/twenty-orm/entity-manager/workspace-entity-manager';
import { computeTwentyORMException } from 'src/engine/twenty-orm/error-handling/compute-twenty-orm-exception';
import {
  TwentyORMException,
  TwentyORMExceptionCode,
} from 'src/engine/twenty-orm/exceptions/twenty-orm.exception';
import { FilesFieldSync } from 'src/engine/twenty-orm/field-operations/files-field-sync/files-field-sync';
import { RelationNestedQueries } from 'src/engine/twenty-orm/field-operations/relation-nested-queries/relation-nested-queries';
import { validateQueryIsPermittedOrThrow } from 'src/engine/twenty-orm/repository/permissions.utils';
import { type WorkspaceDeleteQueryBuilder } from 'src/engine/twenty-orm/repository/workspace-delete-query-builder';
import { WorkspaceSelectQueryBuilder } from 'src/engine/twenty-orm/repository/workspace-select-query-builder';
import { type WorkspaceSoftDeleteQueryBuilder } from 'src/engine/twenty-orm/repository/workspace-soft-delete-query-builder';
import { applyRowLevelPermissionPredicates } from 'src/engine/twenty-orm/utils/apply-row-level-permission-predicates.util';
import { applyTableAliasOnWhereCondition } from 'src/engine/twenty-orm/utils/apply-table-alias-on-where-condition';
import { computeEventSelectQueryBuilder } from 'src/engine/twenty-orm/utils/compute-event-select-query-builder.util';
import { formatData } from 'src/engine/twenty-orm/utils/format-data.util';
import { formatResult } from 'src/engine/twenty-orm/utils/format-result.util';
import { formatTwentyOrmEventToDatabaseBatchEvent } from 'src/engine/twenty-orm/utils/format-twenty-orm-event-to-database-batch-event.util';
import { getObjectMetadataFromEntityTarget } from 'src/engine/twenty-orm/utils/get-object-metadata-from-entity-target.util';
import { validateRLSPredicatesForRecords } from 'src/engine/twenty-orm/utils/validate-rls-predicates-for-records.util';
import { computeObjectTargetTable } from 'src/engine/utils/compute-object-target-table.util';

export class WorkspaceUpdateQueryBuilder<
  T extends ObjectLiteral,
> extends UpdateQueryBuilder<T> {
  private objectRecordsPermissions: ObjectsPermissions;
  private shouldBypassPermissionChecks: boolean;
  private internalContext: WorkspaceInternalContext;
  private authContext: WorkspaceAuthContext;
  private featureFlagMap: FeatureFlagMap;
  private relationNestedConfig:
    | [RelationConnectQueryConfig[], RelationDisconnectQueryFieldsByEntityIndex]
    | null;
  private manyInputs: {
    criteria: string;
    partialEntity: QueryDeepPartialEntity<T>;
  }[];

  private _relationNestedQueries?: RelationNestedQueries;
  private _filesFieldSync?: FilesFieldSync;
  private conditionalUpdate = false;
  private conditionalRecordId?: string;

  // Internal runner capability, never populated from record arguments.
  public withConditionalUpdate(recordId?: string): this {
    this.conditionalUpdate = true;
    this.conditionalRecordId = recordId;
    return this;
  }

  private get relationNestedQueries(): RelationNestedQueries {
    return (this._relationNestedQueries ??= new RelationNestedQueries(
      this.internalContext,
    ));
  }

  private get filesFieldSync(): FilesFieldSync {
    return (this._filesFieldSync ??= new FilesFieldSync(this.internalContext));
  }

  constructor(
    queryBuilder: UpdateQueryBuilder<T>,
    objectRecordsPermissions: ObjectsPermissions,
    internalContext: WorkspaceInternalContext,
    shouldBypassPermissionChecks: boolean,
    authContext: WorkspaceAuthContext,
    featureFlagMap: FeatureFlagMap,
    public readonly rolePermissionConfig?: import('src/engine/twenty-orm/types/role-permission-config').RolePermissionConfig,
  ) {
    super(queryBuilder);
    this.objectRecordsPermissions = objectRecordsPermissions;
    this.internalContext = internalContext;
    this.shouldBypassPermissionChecks = shouldBypassPermissionChecks;
    this.authContext = authContext;
    this.featureFlagMap = featureFlagMap;
  }

  override clone(): this {
    const clonedQueryBuilder = super.clone();

    const workspaceUpdateQueryBuilder = new WorkspaceUpdateQueryBuilder(
      clonedQueryBuilder as UpdateQueryBuilder<T>,
      this.objectRecordsPermissions,
      this.internalContext,
      this.shouldBypassPermissionChecks,
      this.authContext,
      this.featureFlagMap,
      this.rolePermissionConfig,
    ) as this;
    workspaceUpdateQueryBuilder.conditionalUpdate = this.conditionalUpdate;
    workspaceUpdateQueryBuilder.conditionalRecordId = this.conditionalRecordId;

    return workspaceUpdateQueryBuilder;
  }

  override async execute(): Promise<UpdateResult> {
    if (this.conditionalUpdate) return this.executeConditionalUpdate();
    try {
      if (this.manyInputs) {
        return this.executeMany();
      }
      validateQueryIsPermittedOrThrow({
        expressionMap: this.expressionMap,
        objectsPermissions: this.objectRecordsPermissions,
        flatObjectMetadataMaps: this.internalContext.flatObjectMetadataMaps,
        flatFieldMetadataMaps: this.internalContext.flatFieldMetadataMaps,
        objectIdByNameSingular: this.internalContext.objectIdByNameSingular,
        shouldBypassPermissionChecks: this.shouldBypassPermissionChecks,
      });

      const mainAliasTarget = this.getMainAliasTarget();

      const objectMetadata = getObjectMetadataFromEntityTarget(
        mainAliasTarget,
        this.internalContext,
      );

      const eventSelectQueryBuilder = computeEventSelectQueryBuilder<T>({
        queryBuilder: this,
        authContext: this.authContext,
        internalContext: this.internalContext,
        featureFlagMap: this.featureFlagMap,
        expressionMap: this.expressionMap,
        objectRecordsPermissions: this.objectRecordsPermissions,
      });

      const tableName = computeObjectTargetTable(objectMetadata);

      if (this.conditionalUpdate && !this.shouldBypassPermissionChecks) {
        // Internal full before-images are needed to validate proposed RLS
        // changes, but invisible rows must not participate in that validation.
        // Apply RLS without exposing these internal columns to events/results.
        eventSelectQueryBuilder.expressionMap.wheres = [
          ...eventSelectQueryBuilder.expressionMap.wheres,
        ];
        applyRowLevelPermissionPredicates({
          queryBuilder: eventSelectQueryBuilder,
          objectMetadata,
          internalContext: this.internalContext,
          authContext: this.authContext,
          featureFlagMap: this.featureFlagMap,
        });
      }

      const before = await eventSelectQueryBuilder.getMany({
        noFormatting: true,
      });

      if (before.length > QUERY_MAX_RECORDS) {
        throw new TwentyORMException(
          `Cannot update more than ${QUERY_MAX_RECORDS} records at once`,
          TwentyORMExceptionCode.TOO_MANY_RECORDS_TO_UPDATE,
          {
            userFriendlyMessage: msg`You can only update up to ${QUERY_MAX_RECORDS} records at once.`,
          },
        );
      }

      this.expressionMap.wheres = applyTableAliasOnWhereCondition({
        condition: this.expressionMap.wheres,
        tableName,
        aliasName: objectMetadata.nameSingular,
      }) as WhereClause[];

      const nestedRelationQueryBuilder = new WorkspaceSelectQueryBuilder(
        this as unknown as WorkspaceSelectQueryBuilder<T>,
        this.objectRecordsPermissions,
        this.internalContext,
        this.shouldBypassPermissionChecks,
        this.authContext,
        this.featureFlagMap,
        this.rolePermissionConfig,
      );

      const formattedBefore = formatResult<T[]>(
        before,
        objectMetadata,
        this.internalContext.flatObjectMetadataMaps,
        this.internalContext.flatFieldMetadataMaps,
      );

      let filesFieldDiffByEntityIndex = null;
      let filesFieldFileIds = null;

      const updatePayload = Array.isArray(this.expressionMap.valuesSet)
        ? (this.expressionMap.valuesSet[0] ?? {})
        : (this.expressionMap.valuesSet ?? {});

      filesFieldDiffByEntityIndex =
        this.filesFieldSync.computeFilesFieldDiffBeforeUpdateOne(
          updatePayload,
          mainAliasTarget,
          formattedBefore,
        );

      if (isDefined(filesFieldDiffByEntityIndex)) {
        const entities = formattedBefore.map(() => updatePayload);

        const result = await this.filesFieldSync.enrichFilesFields({
          entities,
          filesFieldDiffByEntityIndex,
          workspaceId: this.internalContext.workspaceId,
          target: mainAliasTarget,
        });

        filesFieldFileIds = result.fileIds;

        this.expressionMap.valuesSet = result.entities[0];
      }

      if (isDefined(this.relationNestedConfig)) {
        const updatedValues =
          await this.relationNestedQueries.processRelationNestedQueries({
            entities: this.expressionMap.valuesSet as
              | QueryDeepPartialEntityWithNestedRelationFields<T>
              | QueryDeepPartialEntityWithNestedRelationFields<T>[],
            relationNestedConfig: this.relationNestedConfig,
            queryBuilder: nestedRelationQueryBuilder,
          });

        this.expressionMap.valuesSet =
          updatedValues.length === 1 ? updatedValues[0] : updatedValues;
      }

      this.applyRowLevelPermissionPredicates();

      const valuesSet = this.expressionMap.valuesSet ?? {};
      const updatedRecords: T[] = before.map(
        (record, index) =>
          ({
            ...record,
            ...(Array.isArray(valuesSet)
              ? (valuesSet[index] ?? valuesSet[0] ?? {})
              : valuesSet),
          }) as T,
      );

      this.validateRLSPredicatesForUpdate({
        updatedRecords,
      });

      const result = await super.execute();

      if (this.conditionalUpdate && result.raw.length === 0) {
        return {
          raw: result.raw,
          generatedMaps: [],
          affected: result.affected,
        };
      }

      if (isDefined(filesFieldFileIds)) {
        await this.filesFieldSync.updateFileEntityRecords(filesFieldFileIds);
      }

      const successfulIds = this.conditionalUpdate
        ? result.raw.map((record: { id: string }) => record.id)
        : undefined;
      const afterSelector =
        successfulIds === undefined
          ? eventSelectQueryBuilder
          : computeEventSelectQueryBuilder<T>({
              queryBuilder: this,
              authContext: this.authContext,
              internalContext: this.internalContext,
              featureFlagMap: this.featureFlagMap,
              expressionMap: this.expressionMap,
              objectRecordsPermissions: this.objectRecordsPermissions,
              conditionalRecordIds: successfulIds,
            });
      const successfulBeforeRecords =
        successfulIds === undefined
          ? formattedBefore
          : formattedBefore.filter((record) =>
              successfulIds.includes(record.id),
            );
      const after = await afterSelector.getMany({
        noFormatting: true,
      });

      const formattedAfter = formatResult<T[]>(
        after,
        objectMetadata,
        this.internalContext.flatObjectMetadataMaps,
        this.internalContext.flatFieldMetadataMaps,
      );

      const successfulBefore = this.conditionalUpdate
        ? successfulBeforeRecords.map((record) => {
            const selectedAfter = formattedAfter.find(
              (afterRecord) => afterRecord.id === record.id,
            );
            return Object.fromEntries(
              Object.keys(selectedAfter ?? {})
                .filter((key) => key in record)
                .map((key) => [key, record[key]]),
            ) as T;
          })
        : successfulBeforeRecords;

      this.internalContext.eventEmitterService.emitDatabaseBatchEvent(
        formatTwentyOrmEventToDatabaseBatchEvent({
          action: DatabaseEventAction.UPDATED,
          objectMetadataItem: objectMetadata,
          flatFieldMetadataMaps: this.internalContext.flatFieldMetadataMaps,
          workspaceId: this.internalContext.workspaceId,
          recordsAfter: formattedAfter,
          recordsBefore: successfulBefore,
          authContext: this.authContext,
        }),
      );

      this.internalContext.eventEmitterService.emitDatabaseBatchEvent(
        formatTwentyOrmEventToDatabaseBatchEvent({
          action: DatabaseEventAction.UPSERTED,
          objectMetadataItem: objectMetadata,
          flatFieldMetadataMaps: this.internalContext.flatFieldMetadataMaps,
          workspaceId: this.internalContext.workspaceId,
          recordsAfter: formattedAfter,
          recordsBefore: successfulBefore,
          authContext: this.authContext,
        }),
      );

      const formattedResult = formatResult<T[]>(
        result.raw,
        objectMetadata,
        this.internalContext.flatObjectMetadataMaps,
        this.internalContext.flatFieldMetadataMaps,
      );

      return {
        raw: result.raw,
        generatedMaps: formattedResult,
        affected: result.affected,
      };
    } catch (error) {
      const objectMetadata = getObjectMetadataFromEntityTarget(
        this.getMainAliasTarget(),
        this.internalContext,
      );

      throw await computeTwentyORMException(
        error,
        objectMetadata,
        this.connection.manager as WorkspaceEntityManager,
        this.internalContext,
      );
    }
  }

  private async executeConditionalUpdate(): Promise<UpdateResult> {
    // There is no database-event after-commit hook on a caller-owned runner.
    // Refuse before queries rather than emit irreversible uncommitted events.
    if (this.queryRunner?.isTransactionActive) {
      throw new TwentyORMException(
        'Conditional updates do not support an active caller-owned transaction',
        TwentyORMExceptionCode.METHOD_NOT_ALLOWED,
      );
    }
    if (!this.conditionalRecordId || this.manyInputs) {
      throw new Error('Conditional updates require a trusted single record ID');
    }
    const previousRunner = this.queryRunner;
    const queryRunner = previousRunner ?? this.connection.createQueryRunner();
    let transactionStarted = false;
    try {
      this.setQueryRunner(queryRunner);
      await queryRunner.connect();
      await queryRunner.startTransaction();
      transactionStarted = true;
      validateQueryIsPermittedOrThrow({
        expressionMap: this.expressionMap,
        objectsPermissions: this.objectRecordsPermissions,
        flatObjectMetadataMaps: this.internalContext.flatObjectMetadataMaps,
        flatFieldMetadataMaps: this.internalContext.flatFieldMetadataMaps,
        objectIdByNameSingular: this.internalContext.objectIdByNameSingular,
        shouldBypassPermissionChecks: this.shouldBypassPermissionChecks,
      });
      const objectMetadata = getObjectMetadataFromEntityTarget(
        this.getMainAliasTarget(),
        this.internalContext,
      );
      const selector = () =>
        computeEventSelectQueryBuilder<T>({
          queryBuilder: this,
          authContext: this.authContext,
          internalContext: this.internalContext,
          featureFlagMap: this.featureFlagMap,
          expressionMap: this.expressionMap,
          objectRecordsPermissions: this.objectRecordsPermissions,
        });
      const lockSelector = selector();
      lockSelector.expressionMap.queryType = 'select';
      lockSelector.whereInIds([this.conditionalRecordId]);
      lockSelector.select(lockSelector.expressionMap.mainAlias!.name);
      if (!this.shouldBypassPermissionChecks) {
        applyRowLevelPermissionPredicates({
          queryBuilder: lockSelector,
          objectMetadata,
          internalContext: this.internalContext,
          authContext: this.authContext,
          featureFlagMap: this.featureFlagMap,
        });
      }
      const locked = await lockSelector
        .setLock('pessimistic_write')
        .getMany({ noFormatting: true });
      // The first read deliberately excludes the business guard. A writer may
      // make it true while we wait; evaluate it only against the locked row.
      const before =
        locked.length === 0
          ? []
          : await selector().getMany({ noFormatting: true });
      if (before.length === 0) {
        await queryRunner.commitTransaction();
        transactionStarted = false;
        return { raw: [], generatedMaps: [], affected: 0 };
      }
      const values = this.expressionMap.valuesSet ?? {};
      if (Array.isArray(values) || this.relationNestedConfig) {
        throw new Error(
          'Conditional updates support scalar single-record payloads only',
        );
      }
      this.validateRLSPredicatesForUpdate({
        updatedRecords: before.map((record) => ({ ...record, ...values }) as T),
      });
      this.expressionMap.wheres = applyTableAliasOnWhereCondition({
        condition: this.expressionMap.wheres,
        tableName: computeObjectTargetTable(objectMetadata),
        aliasName: objectMetadata.nameSingular,
        singleTable: true,
      }) as WhereClause[];
      this.andWhereInIds([this.conditionalRecordId]);
      this.applyRowLevelPermissionPredicates();
      const result = await super.execute();
      const formattedAfter = formatResult<T[]>(
        result.raw,
        objectMetadata,
        this.internalContext.flatObjectMetadataMaps,
        this.internalContext.flatFieldMetadataMaps,
      );
      const formattedBefore = formatResult<T[]>(
        before,
        objectMetadata,
        this.internalContext.flatObjectMetadataMaps,
        this.internalContext.flatFieldMetadataMaps,
      );
      const projectedBefore = formattedAfter.map((afterRecord) => {
        const beforeRecord = formattedBefore.find(
          (record) => record.id === afterRecord.id,
        );
        if (!beforeRecord)
          throw new Error(
            'Conditional update is missing its locked before-image',
          );
        return Object.fromEntries(
          Object.keys(afterRecord).map((key) => [key, beforeRecord[key]]),
        ) as T;
      });
      const batches =
        formattedAfter.length === 0
          ? []
          : [DatabaseEventAction.UPDATED, DatabaseEventAction.UPSERTED].map(
              (action) =>
                formatTwentyOrmEventToDatabaseBatchEvent({
                  action,
                  objectMetadataItem: objectMetadata,
                  flatFieldMetadataMaps:
                    this.internalContext.flatFieldMetadataMaps,
                  workspaceId: this.internalContext.workspaceId,
                  recordsAfter: formattedAfter,
                  recordsBefore: projectedBefore,
                  authContext: this.authContext,
                }),
            );
      await queryRunner.commitTransaction();
      transactionStarted = false;
      for (const batch of batches)
        this.internalContext.eventEmitterService.emitDatabaseBatchEvent(batch);
      return {
        raw: result.raw,
        generatedMaps: formattedAfter,
        affected: result.affected,
      };
    } catch (error) {
      if (transactionStarted && queryRunner.isTransactionActive)
        await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      this.queryRunner = previousRunner;
      if (!previousRunner) await queryRunner.release();
    }
  }

  public async executeMany(): Promise<UpdateResult> {
    try {
      for (const input of this.manyInputs) {
        const fakeExpressionMapToValidatePermissions = Object.assign(
          {},
          this.expressionMap,
          {
            wheres: input.criteria,
            valuesSet: input.partialEntity,
          },
        );

        validateQueryIsPermittedOrThrow({
          expressionMap: fakeExpressionMapToValidatePermissions,
          objectsPermissions: this.objectRecordsPermissions,
          flatObjectMetadataMaps: this.internalContext.flatObjectMetadataMaps,
          flatFieldMetadataMaps: this.internalContext.flatFieldMetadataMaps,
          objectIdByNameSingular: this.internalContext.objectIdByNameSingular,
          shouldBypassPermissionChecks: this.shouldBypassPermissionChecks,
        });
      }

      const mainAliasTarget = this.getMainAliasTarget();

      const objectMetadata = getObjectMetadataFromEntityTarget(
        mainAliasTarget,
        this.internalContext,
      );

      const eventSelectQueryBuilder = computeEventSelectQueryBuilder<T>({
        queryBuilder: this,
        authContext: this.authContext,
        internalContext: this.internalContext,
        featureFlagMap: this.featureFlagMap,
        expressionMap: this.expressionMap,
        objectRecordsPermissions: this.objectRecordsPermissions,
      });

      eventSelectQueryBuilder.whereInIds(
        this.manyInputs.map((input) => input.criteria),
      );

      const beforeRecords = await eventSelectQueryBuilder.getMany({
        noFormatting: true,
      });

      const formattedBefore = formatResult<T[]>(
        beforeRecords,
        objectMetadata,
        this.internalContext.flatObjectMetadataMaps,
        this.internalContext.flatFieldMetadataMaps,
      );

      const results: UpdateResult[] = [];

      const nestedRelationQueryBuilder = new WorkspaceSelectQueryBuilder(
        this as unknown as WorkspaceSelectQueryBuilder<T>,
        this.objectRecordsPermissions,
        this.internalContext,
        this.shouldBypassPermissionChecks,
        this.authContext,
        this.featureFlagMap,
        this.rolePermissionConfig,
      );

      this.relationNestedConfig =
        this.relationNestedQueries.prepareNestedRelationQueries(
          this.manyInputs.map(
            (input) => input.partialEntity,
          ) as QueryDeepPartialEntityWithNestedRelationFields<T>[],
          mainAliasTarget,
        );

      let filesFieldDiffByEntityIndex = null;
      let filesFieldFileIds = null;

      const entities = this.manyInputs.map((input) => input.partialEntity);

      filesFieldDiffByEntityIndex =
        this.filesFieldSync.computeFilesFieldDiffBeforeUpdate(
          entities,
          mainAliasTarget,
          formattedBefore,
        );

      if (isDefined(filesFieldDiffByEntityIndex)) {
        const result = await this.filesFieldSync.enrichFilesFields({
          entities,
          filesFieldDiffByEntityIndex,
          workspaceId: this.internalContext.workspaceId,
          target: mainAliasTarget,
        });

        filesFieldFileIds = result.fileIds;

        this.manyInputs = result.entities.map((updatedEntity, index) => ({
          criteria: this.manyInputs[index].criteria,
          partialEntity: updatedEntity,
        }));
      }

      if (isDefined(this.relationNestedConfig)) {
        const updatedValues =
          await this.relationNestedQueries.processRelationNestedQueries({
            entities: this.manyInputs.map((input) => input.partialEntity) as
              | QueryDeepPartialEntityWithNestedRelationFields<T>
              | QueryDeepPartialEntityWithNestedRelationFields<T>[],
            relationNestedConfig: this.relationNestedConfig,
            queryBuilder: nestedRelationQueryBuilder,
          });

        this.manyInputs = updatedValues.map((updatedValue, index) => ({
          criteria: this.manyInputs[index].criteria,
          partialEntity: updatedValue,
        }));
      }

      const beforeRecordById = new Map<string, T>();

      for (const beforeRecord of formattedBefore) {
        if (isDefined(beforeRecord.id)) {
          beforeRecordById.set(beforeRecord.id, beforeRecord);
        }
      }

      for (const input of this.manyInputs) {
        this.expressionMap.valuesSet = input.partialEntity;
        this.where({ id: input.criteria });

        this.applyRowLevelPermissionPredicates();

        const beforeRecord = beforeRecordById.get(input.criteria);
        const updatedRecords = beforeRecord
          ? [
              {
                ...beforeRecord,
                ...input.partialEntity,
              } as T,
            ]
          : [];

        this.validateRLSPredicatesForUpdate({
          updatedRecords,
        });

        const result = await super.execute();

        results.push(result);
      }

      if (isDefined(filesFieldFileIds)) {
        await this.filesFieldSync.updateFileEntityRecords(filesFieldFileIds);
      }

      const afterRecords = await eventSelectQueryBuilder.getMany({
        noFormatting: true,
      });

      const formattedAfter = formatResult<T[]>(
        afterRecords,
        objectMetadata,
        this.internalContext.flatObjectMetadataMaps,
        this.internalContext.flatFieldMetadataMaps,
      );

      this.internalContext.eventEmitterService.emitDatabaseBatchEvent(
        formatTwentyOrmEventToDatabaseBatchEvent({
          action: DatabaseEventAction.UPDATED,
          objectMetadataItem: objectMetadata,
          flatFieldMetadataMaps: this.internalContext.flatFieldMetadataMaps,
          workspaceId: this.internalContext.workspaceId,
          recordsAfter: formattedAfter,
          recordsBefore: formattedBefore,
          authContext: this.authContext,
        }),
      );

      this.internalContext.eventEmitterService.emitDatabaseBatchEvent(
        formatTwentyOrmEventToDatabaseBatchEvent({
          action: DatabaseEventAction.UPSERTED,
          objectMetadataItem: objectMetadata,
          flatFieldMetadataMaps: this.internalContext.flatFieldMetadataMaps,
          workspaceId: this.internalContext.workspaceId,
          recordsAfter: formattedAfter,
          recordsBefore: formattedBefore,
          authContext: this.authContext,
        }),
      );

      const formattedResults = formatResult<T[]>(
        results.flatMap((result) => result.raw),
        objectMetadata,
        this.internalContext.flatObjectMetadataMaps,
        this.internalContext.flatFieldMetadataMaps,
      );

      return {
        raw: results.flatMap((result) => result.raw),
        generatedMaps: formattedResults,
        affected: results.length,
      };
    } catch (error) {
      const objectMetadata = getObjectMetadataFromEntityTarget(
        this.getMainAliasTarget(),
        this.internalContext,
      );

      throw await computeTwentyORMException(
        error,
        objectMetadata,
        this.connection.manager as WorkspaceEntityManager,
        this.internalContext,
      );
    }
  }

  override set(
    _values:
      | QueryDeepPartialEntityWithNestedRelationFields<T>
      | QueryDeepPartialEntityWithNestedRelationFields<T>[],
  ): this;

  override set(_values: QueryDeepPartialEntity<T>): this;

  override set(
    _values:
      | QueryDeepPartialEntityWithNestedRelationFields<T>
      | QueryDeepPartialEntityWithNestedRelationFields<T>[]
      | QueryDeepPartialEntity<T>
      | QueryDeepPartialEntity<T>[],
  ): this {
    const mainAliasTarget = this.getMainAliasTarget();

    const objectMetadata = getObjectMetadataFromEntityTarget(
      mainAliasTarget,
      this.internalContext,
    );

    const extendedValues = _values as
      | QueryDeepPartialEntityWithNestedRelationFields<T>
      | QueryDeepPartialEntityWithNestedRelationFields<T>[];
    let valuesToFormat = _values;

    if (this.conditionalUpdate) {
      if (Array.isArray(_values))
        throw new Error('Conditional updates require one payload');
      validateConditionalUpdatePayload(_values, {
        flatObjectMetadata: objectMetadata,
        flatFieldMetadataMaps: this.internalContext.flatFieldMetadataMaps,
      });
      // This audit value is not part of the caller's conditional payload.
      const actorField = getFlatFieldsFromFlatObjectMetadata(
        objectMetadata,
        this.internalContext.flatFieldMetadataMaps,
      ).find((field) => field.name === 'updatedBy');
      if (actorField?.type === FieldMetadataType.ACTOR) {
        valuesToFormat = {
          ..._values,
          updatedBy: buildActorFromAuthContext(this.authContext),
        };
      }
    }

    this.relationNestedConfig =
      this.relationNestedQueries.prepareNestedRelationQueries(
        extendedValues,
        mainAliasTarget,
      );

    const formattedUpdateSet = formatData(
      valuesToFormat,
      objectMetadata,
      this.internalContext.flatFieldMetadataMaps,
    );

    return super.set(formattedUpdateSet as QueryDeepPartialEntity<T>);
  }

  override select(): WorkspaceSelectQueryBuilder<T> {
    throw new TwentyORMException(
      'This builder cannot morph into a select builder',
      TwentyORMExceptionCode.METHOD_NOT_ALLOWED,
    );
  }

  override delete(): WorkspaceDeleteQueryBuilder<T> {
    throw new TwentyORMException(
      'This builder cannot morph into a delete builder',
      TwentyORMExceptionCode.METHOD_NOT_ALLOWED,
    );
  }

  override softDelete(): WorkspaceSoftDeleteQueryBuilder<T> {
    throw new TwentyORMException(
      'This builder cannot morph into a soft delete builder',
      TwentyORMExceptionCode.METHOD_NOT_ALLOWED,
    );
  }

  override restore(): WorkspaceSoftDeleteQueryBuilder<T> {
    throw new TwentyORMException(
      'This builder cannot morph into a soft delete builder',
      TwentyORMExceptionCode.METHOD_NOT_ALLOWED,
    );
  }

  private getMainAliasTarget(): EntityTarget<T> {
    const mainAliasTarget = this.expressionMap.mainAlias?.target;

    if (!mainAliasTarget) {
      throw new TwentyORMException(
        'Main alias target is missing',
        TwentyORMExceptionCode.MISSING_MAIN_ALIAS_TARGET,
      );
    }

    return mainAliasTarget;
  }

  public setManyInputs(
    inputs: {
      criteria: string;
      partialEntity: QueryDeepPartialEntity<T>;
    }[],
  ): this {
    const mainAliasTarget = this.getMainAliasTarget();

    const objectMetadata = getObjectMetadataFromEntityTarget(
      mainAliasTarget,
      this.internalContext,
    );

    this.manyInputs = inputs.map((input) => ({
      criteria: input.criteria,
      partialEntity: formatData(
        input.partialEntity,
        objectMetadata,
        this.internalContext.flatFieldMetadataMaps,
      ),
    }));

    return this;
  }

  private applyRowLevelPermissionPredicates(): void {
    if (this.shouldBypassPermissionChecks) {
      return;
    }

    const mainAliasTarget = this.getMainAliasTarget();

    const objectMetadata = getObjectMetadataFromEntityTarget(
      mainAliasTarget,
      this.internalContext,
    );

    applyRowLevelPermissionPredicates({
      queryBuilder: this as unknown as WorkspaceSelectQueryBuilder<T>,
      objectMetadata,
      internalContext: this.internalContext,
      authContext: this.authContext,
      featureFlagMap: this.featureFlagMap,
    });
  }

  private validateRLSPredicatesForUpdate({
    updatedRecords,
  }: {
    updatedRecords: T[];
  }): void {
    const mainAliasTarget = this.getMainAliasTarget();
    const objectMetadata = getObjectMetadataFromEntityTarget(
      mainAliasTarget,
      this.internalContext,
    );

    const updatedRecordsFormatted = formatResult<T[]>(
      updatedRecords,
      objectMetadata,
      this.internalContext.flatObjectMetadataMaps,
      this.internalContext.flatFieldMetadataMaps,
    );

    validateRLSPredicatesForRecords({
      records: updatedRecordsFormatted,
      rolePermissionConfig: this.rolePermissionConfig,
      objectMetadata,
      internalContext: this.internalContext,
      authContext: this.authContext,
      shouldBypassPermissionChecks: this.shouldBypassPermissionChecks,
      errorMessage:
        'Updated record does not satisfy row-level security constraints of your current role',
    });
  }
}
