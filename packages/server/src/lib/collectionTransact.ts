import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import { readItemKey } from './collectionItemData';
import {
  assertDataStorage,
  insertItem,
  type ItemFields,
  itemNotFound,
  type ItemRow,
  mapItem,
  type MappedCollectionItem,
  mergeItemFields,
  putItemFields,
  writeVersioned,
} from './collectionItems';
import type { CollectionRow } from './collections';
import type { Transaction } from './dbTransaction';
import { isPlainObject } from './plainObject';
import { readNullableTagBag } from './tags';
import { isUniqueViolation } from './uniqueViolation';
import {
  assertWritePrecondition,
  readWritePrecondition,
  versionConflict,
} from './writePrecondition';

const log = createDebug('naturali-engine:collections');

/** The most operations one batch holds, so its row locks are held briefly. */
export const TRANSACT_MAX_OPERATIONS = 25;

export const TRANSACT_TYPES = [
  'create',
  'put',
  'patch',
  'delete',
  'check',
] as const;

export type TransactType = (typeof TRANSACT_TYPES)[number];

/** Which of its optional fields each type requires, takes or refuses. */
const FIELD_RULES: Record<
  TransactType,
  Record<
    'data' | 'tags' | 'expected_version',
    'required' | 'optional' | 'refused'
  >
> = {
  create: { data: 'required', tags: 'optional', expected_version: 'refused' },
  put: { data: 'required', tags: 'optional', expected_version: 'optional' },
  patch: { data: 'optional', tags: 'optional', expected_version: 'optional' },
  delete: { data: 'refused', tags: 'refused', expected_version: 'optional' },
  check: { data: 'refused', tags: 'refused', expected_version: 'required' },
};

export type TransactOperation = {
  index: number;
  type: TransactType;
  collectionId: string;
  key: string;
  data: unknown;
  tags: Record<string, string> | null | undefined;
  expectedVersion: number | null;
};

/** An operation its caller may make, with the item its authorization judged. */
export type AuthorizedOperation = TransactOperation & {
  collection: CollectionRow;
  stored: MappedCollectionItem | null;
};

type PreparedOperation = AuthorizedOperation & { fields: ItemFields };

export type TransactResult = {
  type: TransactType;
  item: MappedCollectionItem | null;
};

/** Runs one operation's step; its refusal names it in `meta.operation_index`. */
export const atOperation = async <T>(
  index: number,
  run: () => T | Promise<T>
): Promise<T> => {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof DomainError)) throw error;
    throw new DomainError(
      error.code,
      error.message,
      { ...error.meta, operation_index: index },
      {
        cause: error,
        ...(error.relayed && {
          relayed: {
            code: error.wireCode,
            httpStatus: error.httpStatus,
            hint: error.relayedHint,
          },
        }),
      }
    );
  }
};

const invalid = (args: { index: number; reason: string }): DomainError => {
  return new DomainError(
    'VALIDATION_FAILED',
    `operations[${args.index}]: ${args.reason}`,
    { field: `operations[${args.index}]`, operation_index: args.index }
  );
};

const isTransactType = (value: unknown): value is TransactType => {
  return TRANSACT_TYPES.some((type) => {
    return type === value;
  });
};

const assertFields = (args: {
  index: number;
  type: TransactType;
  value: Record<string, unknown>;
}): void => {
  const { index, type, value } = args;
  for (const [field, rule] of Object.entries(FIELD_RULES[type])) {
    const given =
      value[field] !== undefined &&
      !(field === 'expected_version' && value[field] === null);
    if (rule === 'required' && !given) {
      throw invalid({ index, reason: `a ${type} requires ${field}.` });
    }
    if (rule === 'refused' && given) {
      throw invalid({ index, reason: `a ${type} takes no ${field}.` });
    }
  }
};

const readOperation = (args: {
  value: unknown;
  index: number;
}): TransactOperation => {
  const { value, index } = args;
  if (!isPlainObject(value)) {
    throw invalid({ index, reason: 'an operation is an object.' });
  }
  const { type, collection_id: collectionId, key } = value;
  if (!isTransactType(type)) {
    throw invalid({
      index,
      reason: `type must be one of ${TRANSACT_TYPES.join(', ')}.`,
    });
  }
  if (typeof collectionId !== 'string' || typeof key !== 'string') {
    throw invalid({ index, reason: 'collection_id and key are strings.' });
  }
  assertFields({ index, type, value });
  return {
    index,
    type,
    collectionId,
    key: readItemKey(key),
    data: value.data,
    tags: readNullableTagBag(value.tags),
    expectedVersion: readWritePrecondition({ headers: {}, body: value }),
  };
};

/** The batch a body states, refused whole when any of it is malformed. */
export const readTransactOperations = async (
  value: unknown
): Promise<TransactOperation[]> => {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > TRANSACT_MAX_OPERATIONS
  ) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `operations must be an array of 1 to ${TRANSACT_MAX_OPERATIONS} operations.`,
      { field: 'operations' }
    );
  }
  const named = new Set<string>();
  const operations: TransactOperation[] = [];
  for (const [index, entry] of value.entries()) {
    const operation = await atOperation(index, () => {
      return readOperation({ value: entry, index });
    });
    const item = `${operation.collectionId}/${operation.key}`;
    if (named.has(item)) {
      throw invalid({ index, reason: 'an item appears once in a batch.' });
    }
    named.add(item);
    operations.push(operation);
  }
  return operations;
};

const alreadyExists = (args: { key: string; version: number }): DomainError => {
  return new DomainError(
    'VERSION_CONFLICT',
    `Item '${args.key}' already exists, at version ${args.version}.`,
    { current_version: args.version }
  );
};

/** Refuses an operation the item it was authorized on already rules out. */
const assertStored = (operation: AuthorizedOperation): void => {
  const { type, key, stored, expectedVersion } = operation;
  if (type === 'create') {
    if (stored) throw alreadyExists({ key, version: stored.version });
    return;
  }
  if (!stored) {
    if (type === 'put' && expectedVersion === null) return;
    throw itemNotFound(key);
  }
  assertWritePrecondition({
    expectedVersion,
    currentVersion: stored.version,
    resourceLabel: 'Item',
    resourceId: key,
  });
};

const fieldsOf = (operation: AuthorizedOperation): ItemFields => {
  const { type, collection, data, tags, stored } = operation;
  if (type === 'create' || type === 'put') {
    return putItemFields({ collection, data, tags });
  }
  if (type === 'patch') {
    return mergeItemFields({
      collection,
      stored: stored?.data ?? {},
      data,
      tags,
    });
  }
  return {};
};

const lockRow = (args: {
  operation: PreparedOperation;
  transaction: Transaction;
}): Promise<ItemRow | null> => {
  const { operation, transaction } = args;
  return db.CollectionItem.findOne({
    where: { collectionId: operation.collection.id, key: operation.key },
    lock: transaction.LOCK.UPDATE,
    transaction,
  });
};

/** A key deleted and written again restarts at version 1, as another item. */
const isSameItem = (args: {
  stored: MappedCollectionItem | null;
  row: ItemRow | null;
}): boolean => {
  const { stored, row } = args;
  if (!stored || !row) return !stored && !row;
  return (
    row.version === stored.version &&
    row.createdAt.getTime() === stored.created_at.getTime()
  );
};

/**
 * Refuses a locked item that is not the one its operation was authorized and
 * prepared on: its tags decided the first and its `data` the second.
 */
const assertUnmoved = (args: {
  operation: PreparedOperation;
  row: ItemRow | null;
}): void => {
  const { operation, row } = args;
  if (isSameItem({ stored: operation.stored, row })) return;
  if (!row) throw itemNotFound(operation.key);
  if (operation.type === 'create') {
    throw alreadyExists({ key: operation.key, version: row.version });
  }
  if (row.version === operation.stored?.version) {
    throw new DomainError(
      'VERSION_CONFLICT',
      `Item '${operation.key}' was deleted and written again; it is at version ${row.version}.`,
      { current_version: row.version }
    );
  }
  throw versionConflict({
    currentVersion: row.version,
    expectedVersion: operation.expectedVersion,
    resourceLabel: 'Item',
    resourceId: operation.key,
  });
};

const applyOperation = async (args: {
  operation: PreparedOperation;
  row: ItemRow | null;
  transaction: Transaction;
}): Promise<MappedCollectionItem | null> => {
  const { operation, row, transaction } = args;
  const { type, collection, key, fields, expectedVersion } = operation;
  if (!row) return insertItem({ collection, key, fields, transaction });
  if (type === 'check') return mapItem({ row, collection });
  if (type === 'delete') {
    await row.destroy({ transaction });
    return null;
  }
  return writeVersioned({
    collection,
    row,
    fields,
    expectedVersion,
    transaction,
  });
};

/** One order for every batch, so two naming the same items never deadlock. */
const inLockOrder = (operations: PreparedOperation[]): PreparedOperation[] => {
  return [...operations].sort((a, b) => {
    if (a.collection.id !== b.collection.id) {
      return a.collection.id - b.collection.id;
    }
    return a.key < b.key ? -1 : 1;
  });
};

/** Locks every row, then writes: a batch waiting for a lock has written nothing. */
const applyAll = async (args: {
  operations: PreparedOperation[];
  transaction: Transaction;
}): Promise<TransactResult[]> => {
  const { transaction } = args;
  const ordered = inLockOrder(args.operations);
  const rows = new Map<number, ItemRow | null>();
  for (const operation of ordered) {
    await atOperation(operation.index, async () => {
      const row = await lockRow({ operation, transaction });
      assertUnmoved({ operation, row });
      rows.set(operation.index, row);
    });
  }
  const results: TransactResult[] = [];
  for (const operation of ordered) {
    results[operation.index] = {
      type: operation.type,
      item: await atOperation(operation.index, () => {
        return applyOperation({
          operation,
          row: rows.get(operation.index) ?? null,
          transaction,
        });
      }),
    };
  }
  return results;
};

/**
 * The refusal of a batch that lost a key to a concurrent writer, whose row is
 * visible only once this transaction has rolled back.
 */
const lostKey = async (
  operations: PreparedOperation[]
): Promise<DomainError> => {
  for (const { collection, key, index, stored } of operations) {
    if (stored) continue;
    const winner = await db.CollectionItem.findOne({
      where: { collectionId: collection.id, key },
    });
    if (!winner) continue;
    return new DomainError(
      'VERSION_CONFLICT',
      `Item '${key}' was created by a concurrent write; it is at version ${winner.version}.`,
      { current_version: winner.version, operation_index: index }
    );
  }
  return new DomainError(
    'VERSION_CONFLICT',
    'A concurrent write took a key of this batch.'
  );
};

/** Applies the batch in one transaction, all or none; results in its order. */
export const transactCollectionItems = async (args: {
  operations: AuthorizedOperation[];
}): Promise<{ results: TransactResult[] }> => {
  const { operations } = args;
  log('transactCollectionItems: operations=%d', operations.length);
  const [{ collection }] = operations;
  const prepared: PreparedOperation[] = [];
  for (const operation of operations) {
    prepared.push(
      await atOperation(operation.index, () => {
        if (operation.collection.projectId !== collection.projectId) {
          throw new DomainError(
            'VALIDATION_FAILED',
            'Every collection of a batch belongs to one project.',
            { field: 'collection_id' }
          );
        }
        assertStored(operation);
        return { ...operation, fields: fieldsOf(operation) };
      })
    );
  }
  const data = prepared.flatMap(({ fields }) => {
    return fields.data ? [fields.data] : [];
  });
  if (data.length > 0) await assertDataStorage({ collection, data });

  try {
    const results = await db.sequelize.transaction((transaction) => {
      return applyAll({ operations: prepared, transaction });
    });
    return { results };
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    throw await lostKey(prepared);
  }
};
