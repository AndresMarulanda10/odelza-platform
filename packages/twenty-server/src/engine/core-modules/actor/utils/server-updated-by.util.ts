// Keep server provenance out of serialized inputs and out of the SQL payload.
const serverUpdatedBy = new WeakMap<object, unknown>();

export const markServerUpdatedBy = (record: Record<string, unknown>) => {
  if (
    Object.getOwnPropertyDescriptor(record, 'updatedBy') !== undefined &&
    record.updatedBy !== undefined
  ) {
    serverUpdatedBy.set(record, record.updatedBy);
  }
};

export const hasServerUpdatedBy = (record: Record<string, unknown>) =>
  serverUpdatedBy.has(record) &&
  serverUpdatedBy.get(record) === record.updatedBy;
