import type { AdvisoryLockNamespace } from '../advisoryLocks';
import type { StoredError } from '../storedError';

/** An item as its handler receives it. `payload` is stored data: validate it. */
export type QueueItem = {
  id: string;
  publicId: string;
  group: string | null;
  thread: string | null;
  payload: Record<string, unknown>;
  /** Claims made, this one included; fences the holder. */
  attempts: number;
  /** Attempts that threw or were interrupted before this one. */
  failures: number;
  /** An earlier claim called `startEffect`: what it did may have happened. */
  effectStarted: boolean;
  /** The latest failure. */
  error: StoredError | null;
};

/** What names one claim of an item: a later claim makes it stale. */
export type QueueClaim = Pick<QueueItem, 'id' | 'attempts'>;

/**
 * A limit on how many slots of one key are running at once. Each field but
 * `lock` is SQL over the item `t` and what `join` adds.
 */
export type QueueCap = {
  /** An integer naming what is limited; the limit is ignored where it is null. */
  key: string;
  /** The key's limit; null is unlimited. */
  limit: string;
  /** What takes a slot: items sharing one share its slot. */
  slot: string;
  /** Serializes the claims of one key across processes. */
  lock: AdvisoryLockNamespace;
};

type QueueBase = {
  /** Stored on every item, so permanent. */
  name: string;
  /** How long a silent worker keeps an item; renewed while the handler runs. */
  leaseTtlMs: () => number;
  /**
   * SQL joined to the item `t` for `due` and `cap`. A `LEFT JOIN`, so an item
   * whose record is gone still reaches the handler.
   */
  join?: string;
  /** SQL condition an item must also meet to be claimed. */
  due?: string;
  cap?: QueueCap;
  /** An item was claimed after waiting `waitedMs` past its `availableAt`. */
  onClaimed?: (args: { at: number; waitedMs: number }) => void;
};

/** Repeats an item until it is done. */
export type UnlimitedQueue = QueueBase & {
  attempts: 'unlimited';
  onInterrupted: 'repeat';
};

export type LimitedQueue = QueueBase & {
  /** Failed attempts, interruptions included, before the item fails. */
  attempts: number;
  /**
   * What becomes of an item whose worker died, so may have half done it:
   * `repeat` may bill a model or run a tool twice, `fail` ends the item without
   * running its handler again.
   */
  onInterrupted: 'repeat' | 'fail';
};

/**
 * What a queue is, apart from what runs it: the handle that enqueues, counts
 * and discards, so a module that only enqueues depends on no handler.
 */
export type Queue = UnlimitedQueue | LimitedQueue;

type ConsumerBase = {
  handle: (args: { item: QueueItem }) => Promise<void>;
  /** The wait before the next attempt, after `failures` failed ones and `error`, the latest. */
  retryDelayMs: (args: {
    failures: number;
    error: StoredError | null;
  }) => number;
  /** A poll or a claim reached the database, whether or not it found an item. */
  onPolled?: (args: { at: number }) => void;
  /** The item is done and gone. */
  onCompleted?: (args: { item: QueueItem }) => Promise<void>;
  worker: {
    /** Items one drain claims at most. */
    batch: () => number;
    /** Items this process runs at once; undefined is bounded by `batch` only. */
    concurrency?: () => number | undefined;
    intervalMs: number;
    /** Env var overriding `intervalMs`. */
    intervalEnv?: string;
    /** Env var that, set to `true`, keeps this process from running the queue. */
    disabledEnv?: string;
    /** False leaves the queue to another backend. */
    active?: () => boolean;
  };
};

type UnlimitedConsumer = ConsumerBase & { queue: UnlimitedQueue };

export type LimitedConsumer = ConsumerBase & {
  queue: LimitedQueue;
  /**
   * The last handler, once the attempts end. The item is recorded as failed
   * when it resolves; if it throws it runs again after `retryDelayMs`, so it is
   * idempotent.
   */
  onFailed: (args: { item: QueueItem; error: StoredError }) => Promise<void>;
  /** Whether no later attempt can end otherwise: the item fails at once. */
  isFinal?: (error: unknown) => boolean;
  /**
   * What an item kept as failed keeps of its payload, for a queue whose payload
   * holds what must not outlive the work; all of it when omitted.
   */
  failedPayload?: (payload: Record<string, unknown>) => Record<string, unknown>;
};

/** What runs a queue's items. */
export type QueueConsumer = UnlimitedConsumer | LimitedConsumer;

export const hasLastHandler = (
  consumer: QueueConsumer
): consumer is LimitedConsumer => {
  return consumer.queue.attempts !== 'unlimited';
};

export type EnqueuedItem = {
  payload: Record<string, unknown>;
  /** What the item belongs to: how it is counted, released and discarded. */
  group?: string;
  /** Items sharing one run one at a time, in the order they were enqueued. */
  thread?: string;
  /** Not claimed before it; immediately when omitted. */
  availableAt?: Date;
  /** Makes the enqueue a no-op while an item with the same key is pending. */
  dedupeKey?: string;
};

const MAX_RETRY_DELAY_MS = 60_000;

/** A `retryDelayMs` that doubles from two seconds up to a minute. */
export const doublingRetryDelayMs = (args: { failures: number }): number => {
  return Math.min(1000 * 2 ** args.failures, MAX_RETRY_DELAY_MS);
};
