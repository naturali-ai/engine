import createDebug from 'debug';
import { db } from 'src/db';

import { DomainError } from '../errors';
import { outliveCaller } from './callerSignal';
import type { NaturaliEngineEvent } from './eventBus';
import {
  currentCausationChain,
  MAX_EVENT_CAUSATION_DEPTH,
  runWithCausationChain,
} from './eventCausation';
import { buildEventEnvelope } from './eventEnvelope';
import { subscriberReceivesEvent } from './eventMatching';
import { handleEvents } from './eventOutbox';
import { fileException } from './exceptions';
import { loggableError } from './loggableError';
import { projectPausedError, readProjectPause } from './projectPause';
import { evaluateRequestQuotas, quotaBreachError } from './quotaEnforcement';
import { retryTransient } from './transientRetry';
import {
  eventFiringIdempotencyKey,
  reserveEventFiring,
  runEventFiring,
} from './triggerEventFirings';
import { recordRefusedFiring } from './triggerFirings';

const log = createDebug('naturali-engine:triggers');

type TriggerRow = InstanceType<(typeof db)['Trigger']>;
type FiringRow = InstanceType<(typeof db)['TriggerFiring']>;

/**
 * Why a matched trigger was not dispatched. Both refusals end the causal chain
 * rather than the trigger — the trigger stays active and fires again for the
 * next event that is not part of this chain.
 */
type Refusal = { reason: 'repeat' | 'depth'; chain: readonly string[] };

/**
 * Decides whether a matched trigger may extend the chain that led to this
 * event, or `null` when it may.
 *
 * Two independent guards, because they catch different shapes:
 *
 * - **repeat** — the chain already names this trigger, so dispatching it again
 *   is the self-feeding cycle (`agent emits → trigger runs agent → …`). Caught
 *   on the *first* recurrence rather than five hops later, which is also what
 *   keeps a `quotas.exceeded` from the guard below out of its own trigger: the
 *   breach event is emitted inside the chain that already names the trigger a
 *   `*` pattern would match.
 * - **depth** — the chain is long enough that even a cycle with no repeated
 *   trigger (A → B → C → A' …) has stopped being plausible automation.
 */
const refusalFor = (args: {
  trigger: TriggerRow;
  chain: readonly string[];
}): Refusal | null => {
  const triggerId = args.trigger.publicId as string;
  if (args.chain.includes(triggerId)) {
    return { reason: 'repeat', chain: args.chain };
  }
  if (args.chain.length >= MAX_EVENT_CAUSATION_DEPTH) {
    return { reason: 'depth', chain: args.chain };
  }
  return null;
};

const refusalTitle = (args: {
  refusal: Refusal;
  trigger: TriggerRow;
}): string => {
  return args.refusal.reason === 'repeat'
    ? `Event trigger '${args.trigger.name as string}' would re-enter its own causal chain`
    : `Event trigger '${args.trigger.name as string}' exceeded the causation depth limit`;
};

/**
 * Files the `event_trigger_loop` exception for a refused dispatch. Deduped on
 * the trigger and the reason, so a loop that keeps re-arriving is one triage
 * item whose `occurrence_count` reads as how often it was refused.
 *
 * `detail` carries the chain and the event name so the wiring is diagnosable
 * from the exception alone.
 */
const fileLoopException = async (args: {
  trigger: TriggerRow;
  refusal: Refusal;
  event: NaturaliEngineEvent;
}): Promise<void> => {
  await fileException({
    projectId: args.trigger.projectId as number,
    kind: 'event_trigger_loop',
    title: refusalTitle({ refusal: args.refusal, trigger: args.trigger }),
    detail: {
      triggerId: args.trigger.publicId as string,
      eventType: args.event.type,
      reason: args.refusal.reason,
      causationChain: [...args.refusal.chain],
      maxDepth: MAX_EVENT_CAUSATION_DEPTH,
    },
    dedupKey: `event_trigger_loop:${args.trigger.publicId as string}:${args.refusal.reason}`,
  });
};

/**
 * Records the refusal of a matched trigger. The exception is filed first: the
 * row is what marks the pair as answered.
 */
const refuseFiring = async (args: {
  trigger: TriggerRow;
  event: NaturaliEngineEvent;
  refusal: Refusal;
  idempotencyKey: string;
  input: Record<string, unknown>;
}): Promise<void> => {
  const { trigger, refusal } = args;
  log(
    'refuseFiring: trigger=%s reason=%s chain=%o',
    trigger.publicId,
    refusal.reason,
    refusal.chain
  );
  await fileLoopException({ trigger, refusal, event: args.event });
  await recordRefusedFiring({
    trigger,
    source: 'event',
    idempotencyKey: args.idempotencyKey,
    input: args.input,
    error: new DomainError(
      'TRIGGER_CAUSATION_LIMIT',
      refusalTitle({ refusal, trigger }) + '.',
      {
        reason: refusal.reason,
        causation_chain: [...refusal.chain],
        max_depth: MAX_EVENT_CAUSATION_DEPTH,
      }
    ),
  });
};

/**
 * Admits one firing against the project's pause and its `requests` quotas
 * *before* dispatch, which is the only place either can act: an event trigger never passes through
 * the HTTP middleware that admits every other request, so without this a `*`
 * pattern on an agent target is an uncapped spend path.
 *
 * Keyless (`apiKeyPublicId: null`) — the firing arrived on the bus, on no
 * credential — so only project-scope quotas apply. Returns the breach error to
 * record, or `null` when admitted.
 */
const admitFiring = async (args: {
  trigger: TriggerRow;
}): Promise<DomainError | null> => {
  const pause = await readProjectPause({
    projectId: args.trigger.projectId as number,
  });
  if (pause) return projectPausedError(pause);

  const breach = await evaluateRequestQuotas({
    projectId: args.trigger.projectId as number,
    apiKeyPublicId: null,
  }).catch((error: unknown) => {
    // Fails open on a counter error, exactly as the request middleware does: a
    // quota is cost control, not authorization.
    log('admitFiring: failing open on counter error %O', loggableError(error));
    return null;
  });

  return breach ? quotaBreachError(breach) : null;
};

/**
 * Writes the firing of one matched trigger for one event: guard, admit,
 * reserve. Answers the firing to run; `null` when it was refused, or when the
 * pair already has its row.
 *
 * Everything from the guard onward runs inside the extended causation scope, so
 * an event *this* firing causes — including the `quotas.exceeded` the admission
 * below may emit — arrives at the next subscriber carrying this trigger's id and
 * is refused by `refusalFor` rather than recursing.
 */
const reserveFiring = async (args: {
  trigger: TriggerRow;
  event: NaturaliEngineEvent;
  chain: readonly string[];
}): Promise<FiringRow | null> => {
  const { trigger, event, chain } = args;
  const input = buildEventEnvelope({ event });
  const idempotencyKey = eventFiringIdempotencyKey({
    eventId: event.id,
    triggerPublicId: trigger.publicId as string,
  });
  // A repeated event asks no quota and files no exception a second time.
  if (await db.TriggerFiring.count({ where: { idempotencyKey } })) return null;

  const refusal = refusalFor({ trigger, chain });
  if (refusal) {
    await refuseFiring({ trigger, event, refusal, idempotencyKey, input });
    return null;
  }

  const causationChain = [...chain, trigger.publicId as string];

  return runWithCausationChain({
    chain: causationChain,
    fn: async () => {
      const rejected = await admitFiring({ trigger });
      if (rejected) {
        await recordRefusedFiring({
          trigger,
          source: 'event',
          idempotencyKey,
          input,
          error: rejected,
        });
        return null;
      }

      // Imported lazily so this module — subscribed from `app.ts` — stays off
      // the orchestrations↔engine import cycle, matching `triggerScheduler.ts`.
      const { assertFireInputValid, mergeFiringInput } =
        await import('./triggerDispatch');

      // Settled before the row is written, so `input` records what was
      // dispatched.
      const effectiveInput = mergeFiringInput({
        trigger,
        fireInput: input,
        firedAt: new Date(),
      });
      try {
        await assertFireInputValid({ trigger, input: effectiveInput });
      } catch (error) {
        await recordRefusedFiring({
          trigger,
          source: 'event',
          idempotencyKey,
          input: effectiveInput,
          error,
        });
        return null;
      }

      // Written before the trigger's credentials are resolved and before its
      // target is touched: from here the firing is owned by the database, and
      // a process that dies mid-dispatch leaves the sweep something to find.
      return reserveEventFiring({
        triggerDbId: trigger.id as number,
        triggerPublicId: trigger.publicId as string,
        projectId: trigger.projectId as number,
        eventId: event.id,
        input: effectiveInput,
        causationChain,
      });
    },
  });
};

/**
 * Runs the event's firings in turn, detached: the event is done once their
 * rows exist, and one that does not finish is the sweep's.
 */
const runFirings = (firings: FiringRow[]): void => {
  outliveCaller(() => {
    void (async () => {
      for (const firing of firings) {
        await runEventFiring({ firing }).catch((error: unknown) => {
          log(
            'runFirings: firing=%s failed %o',
            firing.publicId,
            loggableError(error)
          );
        });
      }
    })();
  });
};

/**
 * Writes a firing per active event trigger of the project whose filter
 * matches, and runs them. A failure is per trigger: the others still fire, and
 * the event is run again for the one that has no row.
 */
const handleEvent = async (event: NaturaliEngineEvent): Promise<void> => {
  const triggers = await retryTransient({
    label: 'handleEvent.triggerLookup',
    operation: () => {
      return db.Trigger.findAll({
        where: { projectId: event.projectId, type: 'event', active: true },
      });
    },
  });
  const chain = event.causationChain ?? currentCausationChain();
  const firings: FiringRow[] = [];
  const failures: unknown[] = [];

  for (const trigger of triggers) {
    try {
      const matched = await subscriberReceivesEvent({
        carrier: 'triggers',
        filter: {
          events: trigger.events,
          eventResources: trigger.eventResources,
          eventData: trigger.eventData,
        },
        policyIds: trigger.policyIds,
        event,
      });
      if (!matched) continue;
      const firing = await reserveFiring({ trigger, event, chain });
      if (firing) firings.push(firing);
    } catch (error) {
      log(
        'handleEvent: trigger=%s failed for %s %o',
        trigger.publicId,
        event.type,
        loggableError(error)
      );
      failures.push(error);
    }
  }

  runFirings(firings);
  if (failures.length > 0) throw failures[0];
};

/**
 * Subscribes the trigger module to the platform's events, so an `event`
 * trigger starts work with no HTTP loopback in the path.
 */
export const initializeTriggerEventListener = (): void => {
  handleEvents({ subscriber: 'triggers', handle: handleEvent });
};
