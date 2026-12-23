import { randomUUID } from 'node:crypto';

import createDebug from 'debug';

import { db } from '../db';
import { outliveCaller } from './callerSignal';
import type { Transaction } from './dbTransaction';
import { emitResourceEvent } from './eventBus';
import { readWrittenGeneration } from './generations';
import { discardItems, enqueue, type Queue, registerQueue } from './queue';

const log = createDebug('naturali-engine:generation-events');

/** What a listener learns when a generation stops running. */
export type GenerationSettled = {
  generationId: string;
  /** The final text, when the generation completed. */
  assistantContent?: string;
};

type SettledListener = (args: GenerationSettled) => Promise<void>;

const settledListeners: SettledListener[] = [];

/**
 * Runs `listener` after every lifecycle event, once the record it announces is
 * written. A registry rather than an import, so the generation path does not
 * depend on the work that follows a generation. A listener never rejects.
 */
export const onGenerationSettled = (listener: SettledListener): void => {
  settledListeners.push(listener);
};

/** A pending `submit_tool_outputs` action, in its wire shape. */
export type GenerationRequiredActionWire = {
  type: string;
  tool_calls: Array<{ id: string; tool_name: string; args: unknown }>;
};

const LIFECYCLE_EVENTS = [
  'generations.completed',
  'generations.failed',
  'generations.requires_action',
] as const;

/** One settle to announce, as it is held until its effects are written. */
export type SettledGeneration = {
  type: (typeof LIFECYCLE_EVENTS)[number];
  projectId: number;
  generationId: string;
  assistantContent?: string;
  requiredAction?: GenerationRequiredActionWire;
  /** The turn's content may be written nowhere: its reply is not held. */
  zeroRetention: boolean;
};

/**
 * How long a settle's own process has to announce it. Past it, the process is
 * taken for dead and the held item announces the settle.
 */
export const ANNOUNCE_GRACE_MS = 60_000;

/**
 * The settles still to announce. A generation's event carries what its settle
 * then writes (the segment's usage), so it cannot be stored with the settle;
 * this item is, and whoever discards it stores the event in the same
 * transaction: once, by the settle's process or, after the grace, by a worker.
 */
export const settledGenerationsQueue = {
  name: 'generation_settled',
  attempts: 'unlimited',
  onInterrupted: 'repeat',
  leaseTtlMs: () => {
    return 60_000;
  },
} satisfies Queue;

/** Holds the settle's announcement in its transaction, and names it. */
export const holdSettledGeneration = async (args: {
  settled: SettledGeneration;
  transaction: Transaction;
}): Promise<string> => {
  const { assistantContent, ...settled } = args.settled;
  const announcementId = randomUUID();
  await enqueue({
    queue: settledGenerationsQueue,
    group: announcementId,
    availableAt: new Date(Date.now() + ANNOUNCE_GRACE_MS),
    payload: settled.zeroRetention
      ? { ...settled }
      : { ...settled, assistantContent },
    transaction: args.transaction,
  });
  return announcementId;
};

/**
 * The one emit of a generation lifecycle event: `resource_id` is the
 * generation and `data` is its record as `GET /generations/{id}` answers it. A
 * paused turn's record carries no pending calls, so `required_action` rides
 * beside it. A settle already announced is announced by nobody else.
 */
export const announceSettledGeneration = async (args: {
  announcementId: string;
  settled: SettledGeneration;
}): Promise<void> => {
  const { settled } = args;
  log(
    'announceSettledGeneration: type=%s id=%s',
    settled.type,
    settled.generationId
  );
  const announced = await db.sequelize.transaction(async (transaction) => {
    const held = await discardItems({
      queue: settledGenerationsQueue,
      groups: [args.announcementId],
      transaction,
    });
    if (held === 0) return false;
    const row = await db.Generation.findOne({
      where: { publicId: settled.generationId },
      transaction,
    });
    if (!row) return false;
    const record = await readWrittenGeneration({
      row,
      includeUsage: true,
      transaction,
    });
    await emitResourceEvent({
      transaction,
      type: settled.type,
      projectId: settled.projectId,
      projectPublicId: record.project_id,
      resourceType: 'generation',
      resourceId: record.id,
      data: settled.requiredAction
        ? { ...record, required_action: settled.requiredAction }
        : record,
      assistantContent: settled.assistantContent,
      zeroRetention: settled.zeroRetention,
    });
    return true;
  });
  if (!announced) return;

  for (const listener of settledListeners) {
    outliveCaller(() => {
      void listener({
        generationId: settled.generationId,
        assistantContent: settled.assistantContent,
      });
    });
  }
};

const isSettledGeneration = (
  payload: Record<string, unknown>
): payload is Record<string, unknown> & SettledGeneration => {
  return (
    LIFECYCLE_EVENTS.some((type) => {
      return type === payload.type;
    }) &&
    typeof payload.projectId === 'number' &&
    typeof payload.generationId === 'string' &&
    typeof payload.zeroRetention === 'boolean'
  );
};

registerQueue({
  queue: settledGenerationsQueue,
  handle: async ({ item }) => {
    if (!isSettledGeneration(item.payload) || item.group === null) {
      throw new Error(`Item '${item.publicId}' holds no settled generation.`);
    }
    await announceSettledGeneration({
      announcementId: item.group,
      settled: item.payload,
    });
  },
  retryDelayMs: () => {
    return ANNOUNCE_GRACE_MS;
  },
  worker: {
    batch: () => {
      return 10;
    },
    intervalMs: 5000,
    disabledEnv: 'EVENT_WORKER_DISABLED',
  },
});
