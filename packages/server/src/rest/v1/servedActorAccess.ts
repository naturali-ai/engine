import type { Context } from 'src/Context';
import type { NotFoundCode } from 'src/errors/notFound';
import { notFound } from 'src/errors/notFound';

import type { ItemQuestion, ResourceAccess } from './resourceAccess';
import { servedActor } from './servedActor';

type Authorize<A extends { ctx: Context }> = (
  args: A
) => Promise<ResourceAccess>;

/** Whether the item `id` belongs to the actor with public id `actorId`. */
type Belongs = (args: { id: string; actorId: string }) => Promise<boolean>;

const isOutside = async (args: {
  ctx: Context;
  id: string;
  belongs: Belongs;
}): Promise<boolean> => {
  const actorId = servedActor(args.ctx);
  return actorId !== null && !(await args.belongs({ id: args.id, actorId }));
};

/**
 * Refuses the item `id` as if it did not exist when the request serves an
 * actor it does not belong to, for an item no row column of its own names the
 * actor of.
 */
export const assertServedActorOwns = async (args: {
  ctx: Context;
  id: string;
  belongs: Belongs;
  noun: string;
  code?: NotFoundCode;
}): Promise<void> => {
  if (await isOutside(args)) {
    throw notFound({ noun: args.noun, id: args.id, code: args.code });
  }
};

/**
 * An item route's authorizer confined to the served actor: behind it, a
 * request serving another actor reads and writes the item as `404`.
 */
export const servedActorAccess = <A extends { ctx: Context }>(args: {
  access: {
    authorizeRead: Authorize<A>;
    authorizeWrite: Authorize<A>;
    wouldAuthorize: (args: ItemQuestion) => Promise<boolean>;
  };
  /** The `ctx.params` key carrying the item's public id. */
  param: string;
  noun: string;
  belongs: Belongs;
}) => {
  const { access, param, noun, belongs } = args;
  const confined = (authorize: Authorize<A>): Authorize<A> => {
    return async (call) => {
      const allowed = await authorize(call);
      await assertServedActorOwns({
        ctx: call.ctx,
        id: call.ctx.params[param],
        belongs,
        noun,
      });
      return allowed;
    };
  };
  return {
    authorizeRead: confined(access.authorizeRead),
    authorizeWrite: confined(access.authorizeWrite),
    wouldAuthorize: async (question: ItemQuestion): Promise<boolean> => {
      const { ctx, params } = question;
      return (
        !(await isOutside({ ctx, id: params[param], belongs })) &&
        access.wouldAuthorize(question)
      );
    },
  };
};
