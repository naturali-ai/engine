import type { Context } from 'src/Context';
import { notFound, type NotFoundCode } from 'src/errors/notFound';

import { servedActor } from './servedActor';

/** Whether the item `id` belongs to the actor with public id `actorId`. */
type Belongs = (args: { id: string; actorId: string }) => Promise<boolean>;

/**
 * Whose an item is: the actor `belongs` answers for, or `nobody`'s, which
 * states that it is the project's configuration and holds no person's data.
 */
export type ItemOwner = 'nobody' | { belongs: Belongs };

/** Whether the request serves an actor the item does not belong to. */
export const isOutsideServedActor = async (args: {
  ctx: Context;
  id: string;
  owner: ItemOwner;
}): Promise<boolean> => {
  const { id, owner } = args;
  const actorId = servedActor(args.ctx);
  if (actorId === null || owner === 'nobody') return false;
  return !(await owner.belongs({ id, actorId }));
};

/** {@link assertServedActorOwns} for an item whose authorizer states its owner. */
export const assertServedOwner = async (args: {
  ctx: Context;
  id: string;
  owner: ItemOwner;
  label: string;
  errorCode?: NotFoundCode;
}): Promise<void> => {
  if (await isOutsideServedActor(args)) {
    throw notFound({ noun: args.label, id: args.id, code: args.errorCode });
  }
};

/**
 * Refuses the item `id` as if it did not exist when the request serves an
 * actor it does not belong to.
 */
export const assertServedActorOwns = async (args: {
  ctx: Context;
  id: string;
  belongs: Belongs;
  noun: string;
  code?: NotFoundCode;
}): Promise<void> => {
  const { ctx, id, belongs, noun: label, code: errorCode } = args;
  const owner = { belongs };
  await assertServedOwner({ ctx, id, owner, label, errorCode });
};
