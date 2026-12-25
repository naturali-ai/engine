import { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import { actsForOf } from 'src/lib/actsFor';
import { callerDenied } from 'src/lib/authorizationDenial';
import { issueCallerContextToken } from 'src/lib/callerContextTokens';
import { checkIamPermission } from 'src/lib/iamCheck';
import { assertIamTokenIssuer, createIamToken } from 'src/lib/iamTokens';
import {
  assertAttachableAction,
  attachPolicies,
} from 'src/lib/policyAttachments';
import { checkPolicyCoverage } from 'src/lib/policyBoundary';
import { revokePrincipal } from 'src/lib/principalRevocations';
import { projectSrn } from 'src/lib/srnNames';
import { isReservedPrefixKey } from 'src/lib/toolContext';
import {
  discardAuthorizationChecks,
  recordAuthorizationDecision,
} from 'src/middleware/audit';

import {
  parseToolContextBody,
  requireAdmin,
  requireAuth,
  resolveWriteProjectId,
} from './helpers';
import { authorizeNamedPolicyRead } from './policyAccess';

const iamRouter = new Router<Context>();

/** Whether a `tool_context` body names a key under the reserved prefix. */
const reservesKeys = (
  toolContext: Record<string, string> | undefined
): boolean => {
  return Object.keys(toolContext ?? {}).some((key) => {
    return isReservedPrefixKey(key);
  });
};

/**
 * @openapi
 * Managed via packages/server/src/rest/openapi/v1/iam.yaml
 */
iamRouter.post('/iam/check', async (ctx: Context) => {
  requireAuth(ctx);
  const body = ctx.request.body as {
    action?: unknown;
    resource?: unknown;
    context?: { tags?: unknown; keys?: unknown };
  };
  ctx.body = await checkIamPermission({
    isAllowed: ctx.authUser.isAllowed,
    isAllowedOnOrganization: ctx.authUser.isAllowedOnOrganization,
    action: body.action,
    resource: body.resource,
    tags: body.context?.tags,
    keys: body.context?.keys,
  });
  discardAuthorizationChecks(ctx);
});

/**
 * @openapi
 * Managed via packages/server/src/rest/openapi/v1/iam.yaml
 */
iamRouter.post('/iam/policy-coverage', async (ctx: Context) => {
  requireAuth(ctx);
  const body = ctx.request.body as Record<string, unknown>;
  ctx.body = await checkPolicyCoverage({
    holderPolicyIds: body.holder_policy_ids,
    policyIds: body.policy_ids,
    projectId: body.project_id,
    authorizeRead: (policyId) => {
      return authorizeNamedPolicyRead({ ctx, policyId });
    },
  });
  discardAuthorizationChecks(ctx);
});

/**
 * @openapi
 * Managed via packages/server/src/rest/openapi/v1/iam.yaml
 */
iamRouter.get('/iam/caller', async (ctx: Context) => {
  requireAuth(ctx);
  ctx.body = { acts_for: actsForOf(ctx.authUser) };
});

/**
 * @openapi
 * Managed via packages/server/src/rest/openapi/v1/iam.yaml
 */
iamRouter.put('/iam/policy-attachments', async (ctx: Context) => {
  requireAuth(ctx);
  const { authUser } = ctx;
  const body = ctx.request.body as {
    action?: unknown;
    resource?: unknown;
    context?: { tags?: unknown; keys?: unknown };
    policy_ids?: unknown;
  };
  assertAttachableAction(body.action);
  const { allowed } = await checkIamPermission({
    isAllowed: authUser.isAllowed,
    isAllowedOnOrganization: authUser.isAllowedOnOrganization,
    action: body.action,
    resource: body.resource,
    tags: body.context?.tags,
    keys: body.context?.keys,
  });
  const resource = body.resource as string;
  if (!allowed) {
    throw callerDenied({ authUser, action: body.action as string, resource });
  }
  ctx.body = await attachPolicies({
    resource,
    policyIds: body.policy_ids,
    writer: authUser,
  });
});

/** The key issuing a token, its refusal recorded as `action`'s. */
const tokenIssuer = (args: {
  ctx: Context & { authUser: NonNullable<Context['authUser']> };
  body: Record<string, unknown>;
  action: string;
}) => {
  return assertIamTokenIssuer({
    authUser: args.ctx.authUser,
    projectId: args.body.project_id,
    onRefused: () => {
      recordAuthorizationDecision(args.ctx, {
        action: args.action,
        allowed: false,
      });
    },
  });
};

/**
 * @openapi
 * Managed via packages/server/src/rest/openapi/v1/iam.yaml
 */
iamRouter.post('/iam/tokens', async (ctx: Context) => {
  requireAuth(ctx);
  const body = ctx.request.body as Record<string, unknown>;
  const action = 'iam:CreateToken';
  const issuer = await tokenIssuer({ ctx, body, action });
  const { projectPublicId } = issuer;
  const resource = projectSrn({
    projectId: projectPublicId,
    type: 'iam_token',
  });
  const allowed = await ctx.authUser.isAllowed({
    projectPublicId,
    action,
    resource,
  });
  if (!allowed) {
    throw callerDenied({ authUser: ctx.authUser, action, resource });
  }
  const toolContext = parseToolContextBody({
    raw: body.tool_context,
    reservedPrefix: 'pass',
  });
  ctx.status = 201;
  ctx.body = await createIamToken({
    issuer,
    body,
    toolContext,
    mayPinReserved:
      reservesKeys(toolContext) &&
      (await ctx.authUser.isAllowed({
        projectPublicId,
        action: 'iam:PinReservedToolContext',
        resource,
      })),
  });
});

/**
 * @openapi
 * Managed via packages/server/src/rest/openapi/v1/iam.yaml
 */
iamRouter.post('/iam/caller-context-tokens', async (ctx: Context) => {
  await requireAdmin(ctx, 'iam:CreateCallerContextToken', null);
  const body = ctx.request.body as {
    project_id?: unknown;
    context: Record<string, string>;
    expires_in?: number;
  };
  ctx.status = 201;
  ctx.body = await issueCallerContextToken({
    projectId: body.project_id,
    context: body.context,
    expiresIn: body.expires_in,
  });
});

/**
 * @openapi
 * Managed via packages/server/src/rest/openapi/v1/iam.yaml
 */
iamRouter.post('/iam/principal-revocations', async (ctx: Context) => {
  requireAuth(ctx);
  const body = ctx.request.body as {
    project_id?: string;
    principal?: unknown;
  };
  const projectId = await resolveWriteProjectId({
    ctx,
    projectPublicId: body.project_id,
    action: 'iam:RevokePrincipal',
    resourceType: 'iam_principal',
  });
  await revokePrincipal({ projectId, principal: body.principal });
  ctx.status = 204;
});

export { iamRouter };
