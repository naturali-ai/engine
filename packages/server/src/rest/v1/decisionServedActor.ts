import type { Context } from 'src/Context';
import { notFound } from 'src/errors/notFound';
import {
  type ActorDecisionsWhere,
  actorDecisionsWhere,
  findDecisionActorId,
} from 'src/lib/decisionActors';

import type { ItemQuestion, ResourceAccess } from './resourceAccess';
import {
  assertServedActorItem,
  outsideServedActor,
  servedActor,
} from './servedActor';

type Authorize<A extends { ctx: Context }> = (
  args: A
) => Promise<ResourceAccess>;

/**
 * A decision is its work's actor's, as a case or a session is: behind this,
 * a request serving another actor reads and answers it as `404`.
 */
const confined = <A extends { ctx: Context }>(
  authorize: Authorize<A>
): Authorize<A> => {
  return async (args) => {
    const access = await authorize(args);
    if (servedActor(args.ctx) !== null) {
      const id: string = args.ctx.params.decision_id;
      assertServedActorItem({
        ctx: args.ctx,
        actorId: await findDecisionActorId({ id }),
        notFound: () => {
          return notFound({ noun: 'Decision', id });
        },
      });
    }
    return access;
  };
};

/** Every `/decisions/:decision_id` route authorizes through this. */
export const servedActorDecisionAccess = <A extends { ctx: Context }>(access: {
  authorizeRead: Authorize<A>;
  authorizeWrite: Authorize<A>;
  wouldAuthorize: (args: ItemQuestion) => Promise<boolean>;
}) => {
  return {
    authorizeRead: confined(access.authorizeRead),
    authorizeWrite: confined(access.authorizeWrite),
    wouldAuthorize: async (args: ItemQuestion): Promise<boolean> => {
      const { ctx, params } = args;
      const outside =
        servedActor(ctx) !== null &&
        outsideServedActor({
          ctx,
          actorId: await findDecisionActorId({ id: params.decision_id }),
        });
      return !outside && access.wouldAuthorize(args);
    },
  };
};

/** The decisions a listing narrows to: the served actor's, else every one. */
export const decisionListActor = async (
  ctx: Context
): Promise<ActorDecisionsWhere | undefined> => {
  const actorId = servedActor(ctx);
  return actorId === null ? undefined : actorDecisionsWhere({ actorId });
};
