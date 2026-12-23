import createDebug from 'debug';

import type { Transaction } from './dbTransaction';
import {
  emitResourceEvent,
  type EmitTransaction,
  type NaturaliEngineEventTypeFor,
  type NaturaliEngineResourceType,
  resolveProjectPublicId,
} from './eventBus';
import { recordDroppedEvent } from './eventDrops';
import type { EventPlacement } from './eventPlacement';
import { retryTransient } from './transientRetry';

const log = createDebug('naturali-engine:events');

/**
 * Reads inside the write's transaction, where a failure fails the write with
 * its event. With no transaction, retries `operation` and drops the event at
 * `stage` once the retries are spent; `undefined` then means "dropped".
 */
const readOrDrop = async <T>(
  args: {
    stage: 'project_lookup' | 'record_lookup';
    type: string;
    resourceId: string;
    operation: () => Promise<T>;
  } & EmitTransaction
): Promise<T | undefined> => {
  if (args.transaction) return args.operation();
  try {
    return await retryTransient({
      label: `emitLoadedRecordEvent.${args.stage}`,
      operation: args.operation,
    });
  } catch (error) {
    recordDroppedEvent({
      stage: args.stage,
      type: args.type,
      resourceId: args.resourceId,
      error,
    });
    return undefined;
  }
};

/**
 * Emits an event whose `data` is a record the emit site does not hold: it is
 * read through `load`, the module's own `GET` reader, after the write the
 * event announces and in its transaction, which `load` receives. `facts` ride beside the record and never replace one of
 * its keys. `place` states, from the record, its parent or path
 * ({@link EventPlacement}).
 *
 * With `transaction: null` it never throws: a read that outlives its retries
 * drops the event through `recordDroppedEvent`.
 */
export const emitLoadedRecordEvent = async <
  R extends NaturaliEngineResourceType,
  T extends object,
>(
  args: {
    type: NaturaliEngineEventTypeFor<R>;
    projectId: number;
    projectPublicId?: string;
    resourceType: R;
    resourceId: string;
    load: (scope: {
      projectPublicId: string;
      transaction: Transaction | undefined;
    }) => T | Promise<T>;
    facts?: Record<string, unknown> & { [K in keyof T]?: never };
    place: (record: Awaited<T>) => EventPlacement<R>;
    timestamp?: string;
  } & EmitTransaction
): Promise<void> => {
  const transaction = args.transaction ?? undefined;
  log('emitLoadedRecordEvent: type=%s id=%s', args.type, args.resourceId);

  const projectPublicId =
    args.projectPublicId ??
    (await readOrDrop({
      transaction: args.transaction,
      stage: 'project_lookup',
      type: args.type,
      resourceId: args.resourceId,
      operation: () => {
        return resolveProjectPublicId({
          projectId: args.projectId,
          transaction,
        });
      },
    }));
  if (projectPublicId === undefined) return;

  const record = await readOrDrop({
    transaction: args.transaction,
    stage: 'record_lookup',
    type: args.type,
    resourceId: args.resourceId,
    operation: async () => {
      return args.load({ projectPublicId, transaction });
    },
  });
  if (record === undefined) return;

  await emitResourceEvent({
    transaction: args.transaction,
    type: args.type,
    projectId: args.projectId,
    projectPublicId,
    resourceType: args.resourceType,
    resourceId: args.resourceId,
    data: { ...record, ...args.facts },
    timestamp: args.timestamp,
    ...args.place(record),
  });
};
