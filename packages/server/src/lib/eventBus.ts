import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';

import { db } from '../db';
import { outliveCaller } from './callerSignal';
import type { Transaction } from './dbTransaction';
import { currentCausationChain } from './eventCausation';
import { type EventDropStage, recordDroppedEvent } from './eventDrops';
import { dispatchStoredEvents, storeEvents } from './eventOutbox';
import {
  type EventPlacement,
  eventResourceName,
  readEventPlacement,
} from './eventPlacement';
import type {
  EventResourceType,
  NaturaliEngineEventName,
  NaturaliEngineEventType,
  NaturaliEngineEventTypeFor,
  NaturaliEngineResourceType,
  RegisteredEventName,
  RegisteredResourceType,
} from './naturaliEngineEvents';
import { asCustomEventName } from './naturaliEngineEvents';
import { retryTransient } from './transientRetry';

/**
 * The envelope's own vocabulary, re-exported so an emit site imports the names
 * it may use from the same module it emits through.
 */
export type {
  CustomEventName,
  EventResourceType,
  NaturaliEngineEventName,
  NaturaliEngineEventType,
  NaturaliEngineEventTypeFor,
  NaturaliEngineResourceType,
} from './naturaliEngineEvents';

/**
 * Runs a fire-and-forget subscriber write with {@link retryTransient}, and
 * counts the event as dropped via {@link recordDroppedEvent} only once the
 * retries are spent. Every bus subscriber's dispatch handler needs this exact
 * pairing around the write that happens after its own commit, so it is
 * written once here rather than once per subscriber.
 */
export const retryOrRecordDrop = (args: {
  stage: EventDropStage;
  label: string;
  event: Pick<NaturaliEngineEvent, 'type' | 'resourceId'>;
  operation: () => Promise<unknown>;
}): void => {
  void retryTransient({ label: args.label, operation: args.operation }).catch(
    (error: unknown) => {
      recordDroppedEvent({
        stage: args.stage,
        type: args.event.type,
        resourceId: args.event.resourceId,
        error,
      });
    }
  );
};

export interface NaturaliEngineEvent {
  /**
   * This emission's identity, minted once at the emit site.
   *
   * It exists so a subscriber that persists what it received can recognise the
   * same emission twice. `(type, resource_id, timestamp)` cannot: the stamp is
   * millisecond-resolution, so two events of one type on one resource in the
   * same millisecond are indistinguishable.
   */
  id: string;
  /**
   * A platform event name, a deployment-registered one (`eventCatalog.ts`),
   * or — for an orchestration `emit_event` node — the name the template
   * author wrote. See `naturaliEngineEvents.ts`.
   */
  type: NaturaliEngineEventName;
  projectId: number;
  projectPublicId: string;
  resourceType: EventResourceType;
  resourceId: string;
  /** The resource's identity name, nested under its parent for a child. */
  name: string;
  /** A path-addressed resource's path, and on a move the path it left. */
  path?: string;
  previousPath?: string;
  /**
   * The resource payload, carried as an opaque value: the bus never reads a key
   * of it, and neither does {@link emitResourceEvent}.
   */
  data: Record<string, unknown>;
  timestamp: string;
  /**
   * The trigger public ids whose firings led to this event, oldest first —
   * stamped from the ambient causation scope (`eventCausation.ts`). Absent (or
   * empty) for an event a caller caused directly.
   *
   * It exists so a subscriber that *starts work* can see whether it is already
   * inside a chain it began: an event trigger refuses to extend a chain that
   * already names it, or one that has run too deep. Nothing else reads it.
   */
  causationChain?: readonly string[];
  /**
   * The turn's assistant text, on `generations.completed` only, for the memory
   * rules. No other subscriber stores or serializes it.
   */
  assistantContent?: string;
  /** The turn's content may be written nowhere, `assistantContent` included. */
  zeroRetention?: boolean;
}

/**
 * Look up the public ID for an internal project ID.
 * Returns an empty string when the project cannot be found.
 */
export const resolveProjectPublicId = async (args: {
  projectId: number;
  transaction?: Transaction | null;
}): Promise<string> => {
  const project = await db.Project.findByPk(args.projectId, {
    attributes: ['publicId'],
    transaction: args.transaction ?? undefined,
  });
  return project?.publicId ?? '';
};

class NaturaliEngineEventBus extends EventEmitter {}

const eventBus = new NaturaliEngineEventBus();

/**
 * Announces events whose write is committed: to this process's followers, and
 * to the durable subscribers' queues, which hold them already. Their work
 * outlives the emitter: it starts outside its caller.
 */
const announce = (events: readonly NaturaliEngineEvent[]): void => {
  outliveCaller(() => {
    for (const event of events) eventBus.emit('naturali-engine:event', event);
    dispatchStoredEvents(events);
  });
};

/**
 * Runs `run` once the outermost transaction commits, a savepoint's own end not
 * counting. The commit waits for it, so it never rejects.
 */
export const onCommitted = (args: {
  transaction: Transaction;
  run: () => void | Promise<void>;
}): void => {
  // Sequelize runs a savepoint's hooks when the savepoint ends; its types omit
  // the `parent` that tells one.
  const { parent } = args.transaction as Transaction & { parent?: Transaction };
  args.transaction.afterCommit(() => {
    if (!parent) return args.run();
    onCommitted({ transaction: parent, run: args.run });
  });
};

/**
 * What every emit takes: the transaction of the write the event announces, so
 * the two commit or roll back together. `null` is an event no write can carry;
 * it is stored on its own, and one that cannot be is counted, never thrown.
 * `tests/harness/eventSubscribers.test.mjs` lists each such site.
 */
export type EmitTransaction = { transaction: Transaction | null };

/** Stores the events for the durable subscribers, then announces them. */
export const emitEvents = async (
  args: { events: readonly NaturaliEngineEvent[] } & EmitTransaction
): Promise<void> => {
  const { events, transaction } = args;
  if (events.length === 0) return;
  if (transaction) {
    await storeEvents({ events, transaction });
    onCommitted({
      transaction,
      run: () => {
        announce(events);
      },
    });
    return;
  }
  try {
    await retryTransient({
      label: 'emitEvents.storeEvents',
      operation: () => {
        return db.sequelize.transaction((own) => {
          return storeEvents({ events, transaction: own });
        });
      },
    });
  } catch (error) {
    for (const event of events) {
      recordDroppedEvent({
        stage: 'event_store',
        type: event.type,
        resourceId: event.resourceId,
        error,
      });
    }
  }
  announce(events);
};

/**
 * Follows the bus from memory: a process that stops tells its followers
 * nothing. What must act on an event is a durable subscriber instead
 * (`eventOutbox.ts`). Pass `types` to declare which events the subscriber
 * cares about; omit it to receive every event.
 *
 * The filter is here rather than in each subscriber because the names it takes
 * are checked against the registry: a renamed event breaks the subscription at
 * compile time, where a hand-rolled `if (event.type === '…')` silently stops
 * matching.
 */
export const onEvent = (args: {
  types?: readonly NaturaliEngineEventType[];
  handler: (event: NaturaliEngineEvent) => void;
}) => {
  const { types, handler } = args;

  if (!types) {
    eventBus.on('naturali-engine:event', handler);
    return;
  }

  const wanted = new Set<string>(types);

  eventBus.on('naturali-engine:event', (event: NaturaliEngineEvent) => {
    if (wanted.has(event.type)) handler(event);
  });
};

type EnvelopeArgs = {
  type: NaturaliEngineEventName;
  projectId: number;
  projectPublicId?: string;
  resourceType: NaturaliEngineResourceType;
  resourceId: string;
  parentId?: string;
  path?: string | null;
  previousPath?: string | null;
  data: object;
  /**
   * The moment the event describes, when that is not the moment it is emitted.
   * A threshold crossing and a quota breach are both detected against a clock
   * their caller holds, and stamping the wall clock instead would date them by
   * when the bus happened to be reached.
   */
  timestamp?: string;
  assistantContent?: string;
  zeroRetention?: boolean;
} & EmitTransaction;

/**
 * The project's public id, which builds the SRN a subscriber's policy is
 * evaluated against. `null` is a drop: only an event no write carries can lose
 * its lookup, the others fail the write with it.
 */
const projectPublicIdOf = async (
  args: EnvelopeArgs
): Promise<string | null> => {
  if (args.projectPublicId !== undefined) return args.projectPublicId;
  const { projectId, transaction } = args;
  if (transaction) return resolveProjectPublicId({ projectId, transaction });
  try {
    return await retryTransient({
      label: 'buildEvent.resolveProjectPublicId',
      operation: () => {
        return resolveProjectPublicId({ projectId });
      },
    });
  } catch (error) {
    recordDroppedEvent({
      stage: 'project_lookup',
      type: args.type,
      resourceId: args.resourceId,
      error,
    });
    return null;
  }
};

/**
 * The event an emit site describes, its identity and causal chain stamped;
 * `null` when it was dropped. `data` is forwarded as an opaque value, so no
 * key-walking surface is added (`case-convention.md`).
 */
const buildEvent = async (
  args: EnvelopeArgs
): Promise<NaturaliEngineEvent | null> => {
  const causationChain = currentCausationChain();

  // A child without its parent has no name to match or check: never emitted.
  const placement = readEventPlacement(args);
  if (placement === null) {
    recordDroppedEvent({
      stage: 'placement',
      type: args.type,
      resourceId: args.resourceId,
      error: new Error(`${args.resourceType} event carries no parent id`),
    });
    return null;
  }

  const projectPublicId = await projectPublicIdOf(args);
  if (projectPublicId === null) return null;

  const { parentId, ...paths } = placement;
  return {
    id: randomUUID(),
    type: args.type,
    projectId: args.projectId,
    projectPublicId,
    resourceType: args.resourceType,
    resourceId: args.resourceId,
    name: eventResourceName({
      projectPublicId,
      resourceType: args.resourceType,
      resourceId: args.resourceId,
      parentId,
    }),
    ...paths,
    // TypeScript will not assign a mapper's return type to an index
    // signature even though every key is a string. Asserted once here so the
    // call sites carry no double casts; nothing reads a key.
    data: args.data as Record<string, unknown>,
    timestamp: args.timestamp ?? new Date().toISOString(),
    causationChain,
    ...(args.assistantContent === undefined
      ? {}
      : { assistantContent: args.assistantContent }),
    ...(args.zeroRetention ? { zeroRetention: true } : {}),
  };
};

const emitEnvelope = async (args: EnvelopeArgs): Promise<void> => {
  const event = await buildEvent(args);
  if (event) {
    await emitEvents({ events: [event], transaction: args.transaction });
  }
};

/**
 * Emits a registered platform event.
 *
 * `type` is drawn from the registry entry for the `resourceType` given, so an
 * event name that does not belong to that resource — a typo, a rename that
 * missed a site, an event attached to the wrong resource — is a type error here
 * rather than a subscription that silently never matches again. A child's
 * parent and a path-addressed resource's path are required the same way
 * ({@link EventPlacement}).
 */
export const emitResourceEvent = <R extends NaturaliEngineResourceType>(
  args: EmitResourceEventArgs<R>
): Promise<void> => {
  return emitEnvelope(args);
};

/**
 * The event {@link emitResourceEvent} would emit, for a write announcing
 * several resources at once: they go through one {@link emitEvents}, which
 * locks them in one order.
 */
export const buildResourceEvent = <R extends NaturaliEngineResourceType>(
  args: EmitResourceEventArgs<R>
): Promise<NaturaliEngineEvent | null> => {
  return buildEvent(args);
};

export type EmitResourceEventArgs<R extends NaturaliEngineResourceType> = {
  type: NaturaliEngineEventTypeFor<R>;
  projectId: number;
  /** Pass when already loaded, to skip the lookup. */
  projectPublicId?: string;
  resourceType: R;
  resourceId: string;
  data: object;
  /** Pass when the event's moment is not the emit's; see {@link EnvelopeArgs}. */
  timestamp?: string;
  /** See {@link NaturaliEngineEvent.assistantContent}. */
  assistantContent?: string;
  /** See {@link NaturaliEngineEvent.zeroRetention}. */
  zeroRetention?: boolean;
  /** See {@link EmitTransaction}. */
  transaction: Transaction | null;
} & EventPlacement<R>;

/**
 * Emits an event whose name naturali engine does not own: an orchestration `emit_event`
 * node emits whatever the template author wrote, and a webhook subscribed to
 * that name delivers it. That name cannot be a registered literal, so this is
 * the deliberate escape hatch from {@link emitResourceEvent}'s union.
 *
 * It is deliberately the *only* one. A platform emit site that reached for this
 * would put an unregistered event on the bus with no compiler complaint and no
 * row in the generated webhook reference, so
 * `tests/unit/tests/lib/eventTypeContract.test.ts` pins the single call site.
 */
export const emitCustomEvent = <R extends NaturaliEngineResourceType>(
  args: {
    type: string;
    projectId: number;
    projectPublicId?: string;
    resourceType: R;
    resourceId: string;
    data: object;
  } & EventPlacement<R> &
    EmitTransaction
): Promise<void> => {
  return emitEnvelope({
    ...args,
    type: asCustomEventName({ name: args.type }),
  });
};

/**
 * Emits an event a fronting deployment registered and published into a
 * project, and answers it. Its type is a project-held resource
 * (`eventRegistrations.ts`), so the name needs no parent or path.
 */
export const emitRegisteredEvent = async (args: {
  type: RegisteredEventName;
  projectId: number;
  projectPublicId: string;
  resourceType: RegisteredResourceType;
  resourceId: string;
  /** Required by the caller exactly when the type is named under a parent. */
  parentId: string | undefined;
  data: Record<string, unknown>;
  transaction: Transaction;
}): Promise<NaturaliEngineEvent> => {
  const event: NaturaliEngineEvent = {
    id: randomUUID(),
    type: args.type,
    projectId: args.projectId,
    projectPublicId: args.projectPublicId,
    resourceType: args.resourceType,
    resourceId: args.resourceId,
    name: eventResourceName({
      projectPublicId: args.projectPublicId,
      resourceType: args.resourceType,
      resourceId: args.resourceId,
      parentId: args.parentId,
    }),
    data: args.data,
    timestamp: new Date().toISOString(),
    causationChain: currentCausationChain(),
  };
  await emitEvents({ events: [event], transaction: args.transaction });
  return event;
};

export { eventBus };
