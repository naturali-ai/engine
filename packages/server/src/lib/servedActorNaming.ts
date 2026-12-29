import createDebug from 'debug';

import { DomainError } from '../errors';
import { currentActorId } from './actorResolution';
import type { WorkAuthority } from './workAuthority';

const log = createDebug('naturali-engine:servedActorNaming');

/** Refuses an `actor_id` that is not the actor a request serves. */
export const actorMismatch = (actor: string): DomainError => {
  return new DomainError(
    'ACTOR_MISMATCH',
    `This request serves actor ${actor}, so \`actor_id\` must name it.`,
    { actor_id: actor }
  );
};

/** The end user a request or stored work serves, as either carries it. */
type Serving = Pick<WorkAuthority, 'actor'> | null;

/**
 * Whether work under `authority` may run for `actorId`: only for the actor it
 * serves, by its id or one leading to it; any, when it serves none.
 */
export const mayRunForActor = async (args: {
  authority: Serving;
  actorId: string | null;
}): Promise<boolean> => {
  const served = args.authority?.actor ?? null;
  if (served === null || args.actorId === served) return true;
  if (args.actorId === null) return false;
  log('mayRunForActor: served=%s named=%s', served, args.actorId);
  return (
    (await currentActorId(args.actorId)) === (await currentActorId(served))
  );
};

/**
 * Refuses an actor named for work the authority may not run for it. An id that
 * names nothing is refused alike, so the answer never says which ids exist.
 */
export const assertNamesServedActor = async (args: {
  authority: Serving;
  actorId: string;
}): Promise<void> => {
  const served = args.authority?.actor;
  if (!served || (await mayRunForActor(args))) return;
  throw actorMismatch(served);
};
