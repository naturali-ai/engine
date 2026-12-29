import { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import { DomainError } from 'src/errors';
import { findActorGroupMembership } from 'src/lib/actorGroupContext';
import {
  listActorGroupMembers,
  putActorGroupMember,
  removeActorGroupMember,
} from 'src/lib/actorGroupMembers';
import {
  actorGroups,
  createActorGroup,
  deleteActorGroup,
  getActorGroup,
  listActorGroups,
  updateActorGroup,
} from 'src/lib/actorGroups';
import { readsShowing } from 'src/lib/permissionCatalog';
import { projectSrn } from 'src/lib/srnNames';
import { setAuditResourceHint } from 'src/middleware/audit';

import { parsePagination, requireAuth, resolveWriteProjectId } from './helpers';
import { resolveListScope } from './listScope';
import { parseStringQuery } from './queryParams';
import { makeItemRouteAuthorizer } from './resourceAccess';
import { namedListOwner, servedActor } from './servedActor';

const actorGroupsRouter = new Router<Context>();

const itemAccess = makeItemRouteAuthorizer({
  findScope: actorGroups.findScope,
  resourceType: 'actor_group',
  shownBy: readsShowing({ module: 'actor-groups', noun: 'ActorGroup' }),
  param: 'actor_group_id',
  label: 'Actor group',
  owner: {
    belongs: async ({ id, actorId }) => {
      return (
        (await findActorGroupMembership({ group: id, actor: actorId })) !== null
      );
    },
  },
});

/**
 * The one gate of every `/actor-groups/{actor_group_id}` route: a request
 * serving an actor reaches the groups it is in, and `needs: 'admin'` holds it
 * to its admin role there. The caller's policies are checked besides.
 */
const groupAccess = async (args: {
  ctx: Context;
  action: string;
  needs: 'member' | 'admin' | 'write';
}) => {
  const { ctx, action, needs } = args;
  requireAuth(ctx);
  const group: string = ctx.params.actor_group_id;
  const actor = servedActor(ctx);
  if (actor !== null) {
    const membership = await findActorGroupMembership({ group, actor });
    if (!membership) throw actorGroups.notFound(group);
    if (needs === 'admin' && membership.groupRole !== 'admin') {
      throw new DomainError(
        'ACTOR_GROUP_ADMIN_REQUIRED',
        `Actor '${actor}' is not an admin of actor group '${group}'.`,
        { actor_group_id: group, actor_id: actor }
      );
    }
  }
  return needs === 'member'
    ? itemAccess.authorizeRead({ ctx, action })
    : itemAccess.authorizeWrite({ ctx, action });
};

type GroupBody = {
  project_id?: string;
  name?: unknown;
  policy_ids?: string[] | null;
  member_policy_ids?: string[] | null;
};

const POLICY_FIELDS = ['policy_ids', 'member_policy_ids'] as const;

/** The app decides what each role may do, so no actor sets a group's policies. */
const refuseServedPolicies = (args: {
  ctx: Context;
  body: GroupBody;
}): void => {
  if (servedActor(args.ctx) === null) return;
  const field = POLICY_FIELDS.find((name) => {
    return args.body[name] !== undefined;
  });
  if (field === undefined) return;
  throw new DomainError(
    'ACTOR_GROUP_POLICIES_FORBIDDEN',
    `A request serving an actor cannot set ${field} of an actor group.`,
    { field }
  );
};

actorGroupsRouter.get('/actor-groups', async (ctx: Context) => {
  requireAuth(ctx);
  const { projectIds, actorId } = await resolveListScope({
    ctx,
    action: 'actor-groups:ListActorGroups',
    resourceType: 'actor_group',
    projectSelector: 'optional',
    owner: namedListOwner({
      ctx,
      actorId: parseStringQuery({ ctx, name: 'actor_id' }),
    }),
  });
  ctx.body = await listActorGroups({
    projectIds,
    actorId,
    ...parsePagination(ctx),
  });
});

actorGroupsRouter.post('/actor-groups', async (ctx: Context) => {
  requireAuth(ctx);
  const body = ctx.request.body as GroupBody;
  const projectId = await resolveWriteProjectId({
    ctx,
    projectPublicId: body.project_id,
    action: 'actor-groups:CreateActorGroup',
    resourceType: 'actor_group',
  });
  refuseServedPolicies({ ctx, body });
  ctx.status = 201;
  ctx.body = await createActorGroup({
    projectId: Number(projectId),
    name: body.name,
    policyIds: body.policy_ids,
    memberPolicyIds: body.member_policy_ids,
    founder: servedActor(ctx),
    writer: ctx.authUser,
  });
});

actorGroupsRouter.get('/actor-groups/:actor_group_id', async (ctx: Context) => {
  const { projectIds } = await groupAccess({
    ctx,
    action: 'actor-groups:GetActorGroup',
    needs: 'member',
  });
  ctx.body = await getActorGroup({
    projectIds,
    id: ctx.params.actor_group_id,
  });
});

actorGroupsRouter.patch(
  '/actor-groups/:actor_group_id',
  async (ctx: Context) => {
    requireAuth(ctx);
    const { projectIds } = await groupAccess({
      ctx,
      action: 'actor-groups:UpdateActorGroup',
      needs: 'admin',
    });
    const body = ctx.request.body as GroupBody;
    refuseServedPolicies({ ctx, body });
    ctx.body = await updateActorGroup({
      projectIds,
      id: ctx.params.actor_group_id,
      name: body.name,
      policyIds: body.policy_ids,
      memberPolicyIds: body.member_policy_ids,
      writer: ctx.authUser,
    });
  }
);

/** `204 No Content` leaves the audit middleware no body to backfill from. */
const hintGroup = (args: { ctx: Context; projectPublicId: string }): void => {
  const id: string = args.ctx.params.actor_group_id;
  setAuditResourceHint(args.ctx, {
    projectPublicId: args.projectPublicId,
    resourceSrn: projectSrn({
      projectId: args.projectPublicId,
      type: 'actor_group',
      id,
    }),
    resourcePublicId: id,
  });
};

actorGroupsRouter.delete(
  '/actor-groups/:actor_group_id',
  async (ctx: Context) => {
    const { projectIds } = await groupAccess({
      ctx,
      action: 'actor-groups:DeleteActorGroup',
      needs: 'admin',
    });
    const id: string = ctx.params.actor_group_id;
    const group = await getActorGroup({ projectIds, id });
    hintGroup({ ctx, projectPublicId: group.project_id });
    await deleteActorGroup({ projectIds, id });
    ctx.status = 204;
  }
);

actorGroupsRouter.get(
  '/actor-groups/:actor_group_id/members',
  async (ctx: Context) => {
    const { projectIds } = await groupAccess({
      ctx,
      action: 'actor-groups:ListActorGroupMembers',
      needs: 'member',
    });
    ctx.body = await listActorGroupMembers({
      projectIds,
      id: ctx.params.actor_group_id,
      ...parsePagination(ctx),
    });
  }
);

actorGroupsRouter.put(
  '/actor-groups/:actor_group_id/members/:actor_id',
  async (ctx: Context) => {
    const { projectIds } = await groupAccess({
      ctx,
      action: 'actor-groups:PutActorGroupMember',
      needs: 'admin',
    });
    const body = ctx.request.body as { role?: unknown };
    ctx.body = await putActorGroupMember({
      projectIds,
      id: ctx.params.actor_group_id,
      actorId: ctx.params.actor_id,
      role: body.role,
    });
  }
);

actorGroupsRouter.delete(
  '/actor-groups/:actor_group_id/members/:actor_id',
  async (ctx: Context) => {
    const actorId: string = ctx.params.actor_id;
    const { projectIds } = await groupAccess({
      ctx,
      action: 'actor-groups:RemoveActorGroupMember',
      // A member leaves by removing itself.
      needs: servedActor(ctx) === actorId ? 'write' : 'admin',
    });
    const id: string = ctx.params.actor_group_id;
    const group = await getActorGroup({ projectIds, id });
    hintGroup({ ctx, projectPublicId: group.project_id });
    await removeActorGroupMember({ projectIds, id, actorId });
    ctx.status = 204;
  }
);

export { actorGroupsRouter };
