import createDebug from 'debug';

import { createFiringRecord, triggerAuthorityIn } from './triggerFirings';
import { isUniqueViolation } from './uniqueViolation';

const log = createDebug('naturali-engine:triggers');

/**
 * One firing per (event, trigger).
 *
 * The event id is what makes it an identity rather than a guess: an event's
 * type, resource and millisecond stamp are shared by every emission of that
 * type on that resource in that millisecond.
 */
export const eventFiringIdempotencyKey = (args: {
  eventId: string;
  triggerPublicId: string;
}): string => {
  return `${args.eventId}:${args.triggerPublicId}`;
};

/**
 * Stores the firing of one matched (event, trigger) pair, which the queue runs.
 * A pair whose firing another process stored is a no-op: the unique key keeps a
 * redelivered event from a second run of the target.
 */
export const reserveEventFiring = async (args: {
  triggerDbId: number;
  triggerPublicId: string;
  projectId: number;
  eventId: string;
  input: Record<string, unknown>;
  /** The chain the dispatch runs under, including this trigger. */
  causationChain: readonly string[];
}): Promise<void> => {
  const idempotencyKey = eventFiringIdempotencyKey(args);
  try {
    await createFiringRecord({
      triggerId: args.triggerDbId,
      projectId: args.projectId,
      source: 'event',
      input: args.input,
      idempotencyKey,
      causationChain: args.causationChain,
      authority: await triggerAuthorityIn(args),
    });
  } catch (error) {
    /* istanbul ignore next -- any other insert failure is a database fault
       the caller's own error handling owns, not a duplicate to fold into. */
    if (!isUniqueViolation(error)) throw error;
    log('reserveEventFiring: already stored key=%s', idempotencyKey);
  }
};
