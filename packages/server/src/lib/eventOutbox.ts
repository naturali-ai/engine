/**
 * The durable half of the event bus: what a subscriber that must act on an
 * event reads. An event is stored as one queue item per subscriber, in the
 * transaction of the write it announces, so it exists exactly when the write
 * does and outlives the process that made it. Items of one resource run in the
 * order their writes committed.
 *
 * An item is run at least once, so a subscriber keys what it writes on the
 * event's `id`. A done item is deleted; one whose attempts ended stays, marked
 * failed, until its project is deleted, and holds what names the event alone.
 */
import { createHash } from 'node:crypto';

import { MEMORY_RULE_EVENTS } from '@naturali/engine-postgresdb';
import createDebug from 'debug';

import type { Transaction } from './dbTransaction';
import type { NaturaliEngineEvent } from './eventBus';
import { runWithCausationChain } from './eventCausation';
import { recordDroppedEvent } from './eventDrops';
import { turnOwnerOf } from './memoryRuleThreads';
import type { NaturaliEngineEventType } from './naturaliEngineEvents';
import { isPlainObject } from './plainObject';
import {
  discardItems,
  type EnqueuedItem,
  enqueueMany,
  kickQueue,
  type Queue,
  type QueueItem,
  registerQueue,
} from './queue';

const log = createDebug('naturali-engine:eventOutbox');

const LEASE_TTL_MS = 60_000;
const BASE_RETRY_DELAY_MS = 1000;
const MAX_RETRY_DELAY_MS = 60_000;
/** Items of one subscriber a process runs at once, within its database pool. */
const CONCURRENCY = 5;

/** The events that file an exception (`exceptionAutoFile.ts`). */
export const EXCEPTION_FILING_EVENTS = [
  'orchestration_runs.failed',
  'decisions.expired',
  'guardrails.tripwire',
  'generations.chain_limit',
] as const satisfies readonly NaturaliEngineEventType[];

const eventQueue = <N extends string>(args: { name: N; attempts: number }) => {
  return {
    name: `events_${args.name}`,
    attempts: args.attempts,
    onInterrupted: 'repeat',
    leaseTtlMs: () => {
      return LEASE_TTL_MS;
    },
  } satisfies Queue;
};

/**
 * Every subscriber that must act on an event, and the types it receives; `null`
 * is every event, a user-authored or registered one included. A subscriber that
 * is not here follows the in-memory bus (`onEvent`) and misses what a stopped
 * process announced.
 */
const SUBSCRIBERS = {
  webhooks: {
    queue: eventQueue({ name: 'webhooks', attempts: 10 }),
    types: null,
  },
  triggers: {
    queue: eventQueue({ name: 'triggers', attempts: 10 }),
    types: null,
  },
  exceptions: {
    queue: eventQueue({ name: 'exceptions', attempts: 10 }),
    types: EXCEPTION_FILING_EVENTS,
  },
  memory_rules: {
    queue: eventQueue({ name: 'memory_rules', attempts: 10 }),
    types: MEMORY_RULE_EVENTS,
  },
} as const satisfies Record<
  string,
  { queue: Queue; types: readonly NaturaliEngineEventType[] | null }
>;

export type EventSubscriber = keyof typeof SUBSCRIBERS;

const SUBSCRIBER_NAMES = Object.keys(SUBSCRIBERS) as EventSubscriber[];

export const eventQueueOf = (subscriber: EventSubscriber) => {
  return SUBSCRIBERS[subscriber].queue;
};

const receives = (args: {
  subscriber: EventSubscriber;
  event: NaturaliEngineEvent;
}): boolean => {
  const types: readonly string[] | null = SUBSCRIBERS[args.subscriber].types;
  return types === null || types.includes(args.event.type);
};

/**
 * Whether the event reaches the subscriber in this process only: the reply of a
 * zero-retention turn is never written, so the rules that read it run from
 * memory.
 */
const runsUnstored = (args: {
  subscriber: EventSubscriber;
  event: NaturaliEngineEvent;
}): boolean => {
  return (
    args.subscriber === 'memory_rules' && args.event.zeroRetention === true
  );
};

const eventsOf = (args: {
  subscriber: EventSubscriber;
  events: readonly NaturaliEngineEvent[];
  unstored: boolean;
}): NaturaliEngineEvent[] => {
  const { subscriber } = args;
  return args.events.filter((event) => {
    return (
      receives({ subscriber, event }) &&
      runsUnstored({ subscriber, event }) === args.unstored
    );
  });
};

/**
 * One resource's events share a thread. Hashed: a name may outgrow the column.
 * The memory rules read the turns of one owner in order, whatever the resource.
 */
const threadOf = async (args: {
  subscriber: EventSubscriber;
  event: NaturaliEngineEvent;
  transaction: Transaction;
}): Promise<string> => {
  const { event, subscriber, transaction } = args;
  const owner =
    subscriber === 'memory_rules'
      ? await turnOwnerOf({
          conversationPublicId: event.data.conversation_id,
          transaction,
        })
      : null;
  return owner ?? createHash('sha256').update(event.name).digest('hex');
};

/** What is stored: only the memory rules read the turn's reply. */
const storedPayload = (args: {
  subscriber: EventSubscriber;
  event: NaturaliEngineEvent;
}): Record<string, unknown> => {
  if (args.subscriber === 'memory_rules') return { ...args.event };
  const { assistantContent: _reply, ...rest } = args.event;
  void _reply;
  return rest;
};

const isStoredEvent = (
  payload: Record<string, unknown>
): payload is Record<string, unknown> & NaturaliEngineEvent => {
  return (
    [
      payload.id,
      payload.type,
      payload.projectPublicId,
      payload.resourceType,
      payload.resourceId,
      payload.name,
      payload.timestamp,
    ].every((value) => {
      return typeof value === 'string';
    }) &&
    typeof payload.projectId === 'number' &&
    isPlainObject(payload.data)
  );
};

/**
 * Stores the events for every durable subscriber, in `transaction`. Called last
 * in it: the enqueue holds a lock per resource until the commit, taken in one
 * order whatever the order of `events`.
 */
export const storeEvents = async (args: {
  events: readonly NaturaliEngineEvent[];
  transaction: Transaction;
}): Promise<void> => {
  for (const subscriber of SUBSCRIBER_NAMES) {
    const events = eventsOf({
      subscriber,
      events: args.events,
      unstored: false,
    });
    if (events.length === 0) continue;
    log('storeEvents: subscriber=%s events=%d', subscriber, events.length);
    const { transaction } = args;
    const items: EnqueuedItem[] = [];
    for (const event of events) {
      items.push({
        payload: storedPayload({ subscriber, event }),
        group: event.projectPublicId,
        thread: await threadOf({ subscriber, event, transaction }),
        dedupeKey: event.id,
      });
    }
    await enqueueMany({ queue: eventQueueOf(subscriber), transaction, items });
  }
};

/**
 * What a failed item keeps: no `data`, and no `name` or path, which an author
 * wrote. A content purge does not reach the queue.
 */
const identityOf = (
  payload: Record<string, unknown>
): Record<string, unknown> => {
  const {
    id,
    type,
    projectId,
    projectPublicId,
    resourceType,
    resourceId,
    timestamp,
  } = payload;
  return {
    id,
    type,
    projectId,
    projectPublicId,
    resourceType,
    resourceId,
    timestamp,
  };
};

/** `item` holds the event; null for one that reached this process only. */
type EventHandler = (
  event: NaturaliEngineEvent,
  item: QueueItem | null
) => Promise<void>;

const handlers = new Map<EventSubscriber, EventHandler>();

/** The work an event causes carries the event's own causal chain. */
const runHandler = async (args: {
  event: NaturaliEngineEvent;
  item: QueueItem | null;
  handle: EventHandler;
}): Promise<void> => {
  await runWithCausationChain({
    chain: args.event.causationChain ?? [],
    fn: () => {
      return args.handle(args.event, args.item);
    },
  });
};

/**
 * Declares what runs a subscriber's events. A throw is retried, the later
 * events of the resource waiting behind it.
 */
export const handleEvents = (args: {
  subscriber: EventSubscriber;
  handle: EventHandler;
}): void => {
  const { subscriber, handle } = args;
  handlers.set(subscriber, handle);
  registerQueue({
    queue: eventQueueOf(subscriber),
    handle: async ({ item }) => {
      if (!isStoredEvent(item.payload)) {
        throw new Error(`Item '${item.publicId}' holds no event.`);
      }
      await runHandler({ event: item.payload, item, handle });
    },
    retryDelayMs: ({ failures }) => {
      return Math.min(
        BASE_RETRY_DELAY_MS * 2 ** Math.max(0, failures - 1),
        MAX_RETRY_DELAY_MS
      );
    },
    onFailed: ({ item, error }) => {
      recordDroppedEvent({
        stage: 'event_dispatch',
        type: String(item.payload.type),
        resourceId: String(item.payload.resourceId),
        error,
      });
      return Promise.resolve();
    },
    failedPayload: identityOf,
    worker: {
      batch: () => {
        return CONCURRENCY;
      },
      concurrency: () => {
        return CONCURRENCY;
      },
      intervalMs: 2000,
      intervalEnv: 'EVENT_WORKER_INTERVAL_MS',
      disabledEnv: 'EVENT_WORKER_DISABLED',
    },
  });
};

/** Runs what `events` left stored now, and here what may not be stored. */
export const dispatchStoredEvents = (
  events: readonly NaturaliEngineEvent[]
): void => {
  for (const subscriber of SUBSCRIBER_NAMES) {
    if (eventsOf({ subscriber, events, unstored: false }).length > 0) {
      kickQueue({ queue: eventQueueOf(subscriber) });
    }
    const handle = handlers.get(subscriber);
    if (!handle) continue;
    for (const event of eventsOf({ subscriber, events, unstored: true })) {
      void runHandler({ event, item: null, handle }).catch((error: unknown) => {
        recordDroppedEvent({
          stage: 'event_dispatch',
          type: event.type,
          resourceId: event.resourceId,
          error,
        });
      });
    }
  }
};

/** Drops a deleted project's events, failed ones included. */
export const discardProjectEvents = async (args: {
  projectPublicId: string;
  transaction?: Transaction;
}): Promise<void> => {
  for (const subscriber of SUBSCRIBER_NAMES) {
    await discardItems({
      queue: eventQueueOf(subscriber),
      groups: [args.projectPublicId],
      transaction: args.transaction,
    });
  }
};
