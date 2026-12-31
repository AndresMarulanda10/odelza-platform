import { isArray, isObject, isString } from '@sniptt/guards';
import {
  type WhereClause,
  type WhereClauseCondition,
} from 'typeorm/query-builder/WhereClause';

type ApplyTableAliasOnWhereConditionParams = {
  condition: WhereClauseCondition;
  tableName: string;
  aliasName: string;
  singleTable?: boolean;
};

export const applyTableAliasOnWhereCondition = ({
  condition,
  tableName,
  aliasName,
  singleTable = false,
}: ApplyTableAliasOnWhereConditionParams): WhereClauseCondition => {
  if (isString(condition)) {
    if (singleTable) {
      // Target-row filters have no nested SELECT aliases to preserve.
      return condition.split(`"${aliasName}".`).join(`"${tableName}".`);
    }

    const conditionParts = condition.split('.');

    if (conditionParts.length === 1) {
      return condition;
    }

    const [tableNamePart, ...rest] = conditionParts;

    return `${tableNamePart.replace(aliasName, tableName)}.${rest.join('.')}`;
  }

  if (isArray(condition)) {
    return condition.map((where: WhereClause) => {
      return {
        ...where,
        condition: applyTableAliasOnWhereCondition({
          condition: where.condition,
          tableName,
          aliasName,
          singleTable,
        }),
      };
    });
  }

  if (isObject(condition)) {
    if ('condition' in condition) {
      return {
        ...condition,
        condition: applyTableAliasOnWhereCondition({
          condition: condition.condition,
          tableName,
          aliasName,
          singleTable,
        }),
      };
    }

    if ('operator' in condition) {
      return condition;
    }
  }

  return condition;
};
