import { Injectable } from '@nestjs/common';
import { validateUpdatePrecondition } from './utils/validate-update-precondition.util';
import { validateConditionalUpdatePayload } from './utils/validate-conditional-update-payload.util';

import { msg } from '@lingui/core/macro';
import { CoreObjectNameSingular, type ObjectRecord } from 'twenty-shared/types';

import { WorkspaceAuthContext } from 'src/engine/core-modules/auth/types/workspace-auth-context.type';
import { CommonBaseQueryRunnerService } from 'src/engine/api/common/common-query-runners/common-base-query-runner.service';
import { CommonUpdateManyQueryRunnerService } from 'src/engine/api/common/common-query-runners/common-update-many-query-runner.service';
import {
  CommonQueryRunnerException,
  CommonQueryRunnerExceptionCode,
} from 'src/engine/api/common/common-query-runners/errors/common-query-runner.exception';
import { CommonBaseQueryRunnerContext } from 'src/engine/api/common/types/common-base-query-runner-context.type';
import { CommonExtendedQueryRunnerContext } from 'src/engine/api/common/types/common-extended-query-runner-context.type';
import {
  CommonExtendedInput,
  CommonInput,
  CommonQueryNames,
  UpdateOneQueryArgs,
} from 'src/engine/api/common/types/common-query-args.type';
import { assertIsValidUuid } from 'src/engine/api/graphql/workspace-query-runner/utils/assert-is-valid-uuid.util';
import { hasServerUpdatedBy } from 'src/engine/core-modules/actor/utils/server-updated-by.util';
import { FlatEntityMaps } from 'src/engine/metadata-modules/flat-entity/types/flat-entity-maps.type';
import { FlatFieldMetadata } from 'src/engine/metadata-modules/flat-field-metadata/types/flat-field-metadata.type';
import { FlatObjectMetadata } from 'src/engine/metadata-modules/flat-object-metadata/types/flat-object-metadata.type';
import { assertMutationNotOnRemoteObject } from 'src/engine/metadata-modules/object-metadata/utils/assert-mutation-not-on-remote-object.util';
import { validateTaskTimelineRecordUpdate } from 'src/modules/task/timeline/task-timeline-domain.service';
import { type TaskTimelineRecord } from 'src/modules/task/timeline/types/task-timeline.types';

@Injectable()
export class CommonUpdateOneQueryRunnerService extends CommonBaseQueryRunnerService<
  UpdateOneQueryArgs,
  ObjectRecord
> {
  constructor(
    private readonly commonUpdateManyQueryRunnerService: CommonUpdateManyQueryRunnerService,
  ) {
    super();
  }
  protected readonly operationName = CommonQueryNames.UPDATE_ONE;

  async run(
    args: CommonExtendedInput<UpdateOneQueryArgs>,
    queryRunnerContext: CommonExtendedQueryRunnerContext,
  ): Promise<ObjectRecord> {
    assertIsValidUuid(args.id);
    const conditional = args.precondition !== undefined;
    let precondition;
    if (conditional) {
      // Caller fields were already validated before the hook. Only its exact
      // server-authored audit value is exempt from this second validation.
      const conditionalData = { ...args.data };
      if (hasServerUpdatedBy(args.data)) {
        delete conditionalData.updatedBy;
      }
      validateConditionalUpdatePayload(conditionalData, queryRunnerContext);
      const validated = validateUpdatePrecondition(
        args.precondition,
        queryRunnerContext,
        queryRunnerContext.repository.objectRecordsPermissions ?? {},
        'shouldBypassPermissionChecks' in
          queryRunnerContext.rolePermissionConfig &&
          queryRunnerContext.rolePermissionConfig.shouldBypassPermissionChecks,
      );
      precondition = this.filterArgProcessor.process({
        filter: validated,
        flatObjectMetadata: queryRunnerContext.flatObjectMetadata,
        flatObjectMetadataMaps: queryRunnerContext.flatObjectMetadataMaps,
        flatFieldMetadataMaps: queryRunnerContext.flatFieldMetadataMaps,
      });
      // Fail closed if native normalization ever removes an operator or field.
      validateUpdatePrecondition(
        precondition,
        queryRunnerContext,
        queryRunnerContext.repository.objectRecordsPermissions ?? {},
        'shouldBypassPermissionChecks' in
          queryRunnerContext.rolePermissionConfig &&
          queryRunnerContext.rolePermissionConfig.shouldBypassPermissionChecks,
      );
    }
    if (
      queryRunnerContext.flatObjectMetadata.nameSingular ===
      CoreObjectNameSingular.Task
    ) {
      const currentTask = await queryRunnerContext.repository.findOneBy({
        id: args.id,
      });

      if (currentTask) {
        validateTaskTimelineRecordUpdate({
          currentTask: currentTask as TaskTimelineRecord,
          update: args.data as TaskTimelineRecord,
        });
      }
    }

    const result = await this.commonUpdateManyQueryRunnerService.run(
      {
        ...args,
        filter: conditional
          ? { and: [{ id: { eq: args.id } }, precondition!] }
          : { id: { eq: args.id } },
      },
      queryRunnerContext,
      conditional ? { conditionalUpdate: true, recordId: args.id } : undefined,
    );

    if (!result || result.length === 0) {
      if (conditional) {
        throw new CommonQueryRunnerException(
          'Update precondition failed',
          CommonQueryRunnerExceptionCode.PRECONDITION_FAILED,
          { userFriendlyMessage: msg`Update precondition failed` },
        );
      }
      throw new CommonQueryRunnerException(
        'Record not found',
        CommonQueryRunnerExceptionCode.RECORD_NOT_FOUND,
        {
          userFriendlyMessage: msg`This record does not exist or has been deleted.`,
        },
      );
    }

    return result[0];
  }

  async computeArgs(
    args: CommonInput<UpdateOneQueryArgs>,
    queryRunnerContext: CommonBaseQueryRunnerContext,
  ): Promise<CommonInput<UpdateOneQueryArgs>> {
    if (args.precondition !== undefined) {
      validateConditionalUpdatePayload(args.data, queryRunnerContext);
    }
    const {
      authContext,
      flatObjectMetadata,
      flatFieldMetadataMaps,
      flatObjectMetadataMaps,
    } = queryRunnerContext;

    return {
      ...args,
      data: (
        await this.dataArgProcessor.process({
          partialRecordInputs: [args.data],
          authContext,
          flatObjectMetadata,
          flatFieldMetadataMaps,
          flatObjectMetadataMaps,
          shouldBackfillPositionIfUndefined: false,
        })
      )[0],
    };
  }

  async processQueryResult(
    queryResult: ObjectRecord,
    flatObjectMetadata: FlatObjectMetadata,
    flatObjectMetadataMaps: FlatEntityMaps<FlatObjectMetadata>,
    flatFieldMetadataMaps: FlatEntityMaps<FlatFieldMetadata>,
    authContext: WorkspaceAuthContext,
  ): Promise<ObjectRecord> {
    return this.commonResultGettersService.processRecord(
      queryResult,
      flatObjectMetadata,
      flatObjectMetadataMaps,
      flatFieldMetadataMaps,
      authContext.workspace.id,
    );
  }

  async validate(
    args: CommonInput<UpdateOneQueryArgs>,
    queryRunnerContext: CommonBaseQueryRunnerContext,
  ): Promise<void> {
    const { flatObjectMetadata } = queryRunnerContext;

    assertMutationNotOnRemoteObject(flatObjectMetadata);
    assertIsValidUuid(args.id);
  }
}
