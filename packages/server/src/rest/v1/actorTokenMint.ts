import type { Context } from 'src/Context';
import { actingGroup } from 'src/lib/actorGroupContext';
import {
  createActorToken,
  findActorTokenActorScope,
  validateActorTokenAudience,
} from 'src/lib/actorTokens';
import type { Transaction } from 'src/lib/dbTransaction';

import { requireAuth, resolveWriteProjectId } from './helpers';
import { servedActorGroup } from './servedActor';

/**
 * The one way a request mints an actor token: `actors:CreateActorToken` on the
 * actor, then the writer rule on `policyIds`. `POST /actor-tokens` and a
 * sign-in's verify both cross it.
 */
export const mintActorToken = async (args: {
  ctx: Context;
  actorId: string;
  audience: unknown;
  policyIds: string[] | undefined;
  /** The group the token acts in; null for a sign-in, which names none. */
  actorGroupId: string | null;
  beforeIssue: ((transaction: Transaction) => Promise<void>) | null;
}) => {
  const { ctx } = args;
  requireAuth(ctx);
  const audience = validateActorTokenAudience(args.audience);
  const scope = await findActorTokenActorScope({ actorId: args.actorId });
  await resolveWriteProjectId({
    ctx,
    projectPublicId: scope.projectPublicId,
    action: 'actors:CreateActorToken',
    resourceType: 'actor',
    resourceId: args.actorId,
  });
  return createActorToken({
    actorId: args.actorId,
    audience,
    policyIds: args.policyIds,
    actorGroupId: actingGroup({
      credential: servedActorGroup(ctx),
      named: args.actorGroupId,
    }),
    writer: ctx.authUser,
    beforeIssue: args.beforeIssue,
  });
};
