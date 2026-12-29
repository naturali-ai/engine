import type { AuthUser, Context } from 'src/Context';
import { DomainError, notFound } from 'src/errors';
import {
  detectStaticMetadataViolations,
  type FormationActor,
  getFormation,
} from 'src/lib/formations';
import type { FormationAuthorizationRequest } from 'src/lib/formationsTypes';
import { senderOf } from 'src/lib/identifiedPrincipal';
import { readNullableMetadataBag } from 'src/lib/metadataBag';
import { projectSrn } from 'src/lib/srnNames';
import { recordAuthorizationDecision } from 'src/middleware/audit';

import {
  requestPrincipalFromCtx,
  requireAuth,
  requireCallerUser,
  resolveWriteProjectId,
  resolveWriteProjectPublicId,
} from './helpers';
import { requireAllowed } from './resourceAccess';
import { servedActor } from './servedActor';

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
  const formation = await getFormation({
    id: args.id,
    serves: servedActor(ctx),
  });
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

/** The name a refusal gives the resource: by its physical id, never by where that leads. */
export const refusedName = (args: {
  projectPublicId: string;
  request: FormationAuthorizationRequest;
  resource: string;
}): string => {
  const { namedId, type } = args.request.target;
  return namedId === undefined
    ? args.resource
    : projectSrn({ projectId: args.projectPublicId, type, id: namedId });
};

/** Who the request is to a supervision a template declares. */
export const formationSenderOf = (
  ctx: Context & { authUser: AuthUser }
): FormationActor['sender'] => {
  return () => {
    return senderOf(ctx.authUser);
  };
};

/**
 * The deploying caller: the account it acts for and the credential itself.
 * A credential with no user is refused naming `action`, the route's own.
 */
export const formationActorOf = (args: {
  ctx: Context & { authUser: AuthUser };
  action: string;
}): FormationActor => {
  const { ctx } = args;
  return {
    userId: requireCallerUser(ctx, args.action).id,
    serves: servedActor(ctx),
    author: requestPrincipalFromCtx(ctx),
    sender: formationSenderOf(ctx),
    isAllowed: ctx.authUser.isAllowed,
    getPolicies: ctx.authUser.getPolicies,
    getLabeledPolicies: ctx.authUser.getLabeledPolicies,
    iamToken: ctx.authUser.iamToken,
    onBehalfOfPrincipal: ctx.authUser.onBehalfOfPrincipal,
    ...(ctx.authUser.actsForIssuedAt === undefined
      ? {}
      : { actsForIssuedAt: ctx.authUser.actsForIssuedAt }),
    terms: ctx.authUser.terms,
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

export type DeployBody = {
  project_id?: string;
  name: string;
  template?: unknown;
  metadata?: unknown;
  parameters?: Record<string, string>;
};

export type DeployScope = {
  projectId: number;
  projectPublicId: string;
  metadata: Record<string, unknown> | null | undefined;
};

/** The project a deploy writes to, once `action` is allowed there. */
export const deployScope = async (args: {
  ctx: Context & { authUser: AuthUser };
  body: DeployBody;
  action: string;
}): Promise<DeployScope> => {
  const { ctx, body } = args;
  const projectId = await resolveWriteProjectId({
    ctx,
    projectPublicId: body.project_id,
    action: args.action,
    resourceType: 'formation',
  });
  const projectPublicId = resolveWriteProjectPublicId({
    ctx,
    projectPublicId: body.project_id,
  });
  const metadata = readNullableMetadataBag(body.metadata);
  assertStaticMetadata(metadata);
  return { projectId: Number(projectId), projectPublicId, metadata };
};
