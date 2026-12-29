import { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import { getActor, getActorTags, updateActorTags } from 'src/lib/actors';

import { authorizeActor } from './actorAccess';
import type { AuthenticatedContext } from './helpers';
import { registerTagRoutes, type TagAccess } from './tagRoutes';

const actorTagsRouter = new Router<Context>();

const resolveActor = async (args: {
  ctx: AuthenticatedContext;
  access: TagAccess;
}) => {
  await authorizeActor({
    ctx: args.ctx,
    action: args.access === 'read' ? 'actors:GetActor' : 'actors:UpdateActor',
  });
  return getActor({ id: args.ctx.params.actor_id });
};

registerTagRoutes({
  router: actorTagsRouter,
  path: '/actors/:actor_id/tags',
  resolve: resolveActor,
  readTags: ({ resource }) => {
    return getActorTags({ id: resource.id });
  },
  writeTags: ({ resource, tags, merge }) => {
    return updateActorTags({ id: resource.id, tags, merge });
  },
  systemTags: {
    action: 'actors:UpdateActorSystemTags',
    target: ({ resource }) => {
      return { type: 'actor', publicId: resource.id };
    },
  },
});

export { actorTagsRouter };
