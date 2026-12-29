import type { Context } from 'src/Context';
import { notFound } from 'src/errors';
import { actors } from 'src/lib/actors';
import { readsShowing } from 'src/lib/permissionCatalog';

import { makeItemRouteAuthorizer, type ResourceAccess } from './resourceAccess';
import { assertServedActorItem } from './servedActor';

type ActorCall = { ctx: Context; action: string };

const itemAccess = makeItemRouteAuthorizer({
  findScope: actors.findScope,
  resourceType: 'actor',
  shownBy: readsShowing({ module: 'actors', noun: 'Actor' }),
  param: 'actor_id',
  label: 'Actor',
  owner: {
    belongs: async ({ id, actorId }) => {
      return id === actorId;
    },
  },
});

/**
 * Every `/actors/:actor_id` route authorizes here, on the actor's own SRN and
 * tags. A request serving an actor reaches that one only: any other is `404`
 * before a policy is asked, so a refusal never says it exists.
 *
 * A denied read is a `403` as a write is, where most modules hide the item.
 */
export const authorizeActor = async (
  args: ActorCall
): Promise<ResourceAccess> => {
  const { actor_id: id } = args.ctx.params;
  assertServedActorItem({
    ctx: args.ctx,
    actorId: id,
    notFound: () => {
      return notFound({ noun: 'Actor', id });
    },
  });
  return itemAccess.authorize({ ...args, onDenied: 'refuse' });
};
