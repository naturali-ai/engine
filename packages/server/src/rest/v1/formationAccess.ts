import type { AuthUser, Context } from 'src/Context';
import { DomainError, notFound } from 'src/errors';
import {
  detectStaticMetadataViolations,
  type FormationActor,
  getFormation,
} from 'src/lib/formations';
import { projectSrn } from 'src/lib/srnNames';
import { recordAuthorizationDecision } from 'src/middleware/audit';

import {
  requestPrincipalFromCtx,
  requireAuth,
  requireCallerUser,
} from './helpers';
import { requireAllowed } from './resourceAccess';

/**
 * The formation `id` names, once the caller may take `action` on it: its
 * system tags are the check's bag.
 */
export const authorizeFormation = async (args: {
  ctx: Context;
  action: string;
  id: string;
}) => {
  const { ctx } = args;
  requireAuth(ctx);
  const formation = await getFormation({ id: args.id });
  await requireAllowed({
    ctx,
    check: {
      projectPublicId: formation.project_id,
      action: args.action,
      resource: projectSrn({
        projectId: formation.project_id,
        type: 'formation',
        id: formation.id,
      }),
      systemTagBags: [formation.system_tags],
    },
    notFound: notFound({ noun: 'Formation', id: args.id }),
  });
  return formation;
};

/** The deploying caller: the account it acts for and the credential itself. */
export const formationActorOf = (
  ctx: Context & { authUser: AuthUser }
): FormationActor => {
  return {
    userId: requireCallerUser(ctx, 'formations:CreateFormation').id,
    author: requestPrincipalFromCtx(ctx),
    isAllowed: ctx.authUser.isAllowed,
    getPolicies: ctx.authUser.getPolicies,
    getLabeledPolicies: ctx.authUser.getLabeledPolicies,
    iamToken: ctx.authUser.iamToken,
    onBehalfOfPrincipal: ctx.authUser.onBehalfOfPrincipal,
    ...(ctx.authUser.actsForIssuedAt === undefined
      ? {}
      : { actsForIssuedAt: ctx.authUser.actsForIssuedAt }),
    keyPolicyBoundary: ctx.authUser.apiKeyPolicyIds,
    narrowed: ctx.authUser.narrowing === 'beyond_key',
    unrestricted: ctx.authUser.unrestricted,
    recordRefusal: (action) => {
      recordAuthorizationDecision(ctx, { action, allowed: false });
    },
  };
};

// Only `template.metadata` resolves at deploy, so an expression here is
// rejected loudly instead of being stored verbatim and never resolved.
export const assertStaticMetadata = (metadata: unknown): void => {
  if (metadata === undefined || metadata === null) return;
  const violations = detectStaticMetadataViolations(metadata);
  if (violations.length === 0) return;
  throw new DomainError(
    'FORMATION_INVALID_METADATA',
    `Invalid formation metadata: ${violations
      .map((v) => {
        return v.message;
      })
      .join('; ')}`,
    { details: violations }
  );
};
