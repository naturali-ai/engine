import { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import { DomainError } from 'src/errors';
import type { PolicyDocument } from 'src/lib/iam';
import {
  createPolicy,
  deletePolicy,
  findPolicyScope,
  getPolicy,
  listPolicies,
  updatePolicy,
} from 'src/lib/policies';

import {
  type AuthenticatedContext,
  parseEnumQuery,
  parsePagination,
  requireAdmin,
  requireAuth,
  requireProjectAccess,
  resolveWriteProjectId,
  resolveWriteProjectPublicId,
} from './helpers';
import {
  authorizeGlobalPolicies,
  authorizeOrganizationPolicy,
  authorizePolicy,
  policyNotFound,
} from './policyAccess';
import { parseStringQuery } from './queryParams';
import { registerSystemTagRoutes } from './tagRoutes';

const policiesRouter = new Router<Context>();

/**
 * Whether a request concerns one project's policies rather than the global
 * set: it names a project, or its credential is bound to one.
 */
const targetsProject = (args: {
  ctx: Context;
  projectPublicId?: string;
}): boolean => {
  const { authUser } = args.ctx;
  return (
    args.projectPublicId !== undefined ||
    authUser?.apiKeyProjectPublicId !== undefined ||
    authUser?.oauthProjectPublicId !== undefined
  );
};

const refuseOrganizationWith = (field: string): DomainError => {
  return new DomainError(
    'VALIDATION_FAILED',
    `organization_id and ${field} are mutually exclusive.`
  );
};

const throwIfInvalid = <T extends object>(
  result: T | { invalid: true; errors: string[] }
): T => {
  if ('invalid' in result) {
    throw new DomainError('VALIDATION_FAILED', 'Invalid policy document', {
      details: result.errors,
    });
  }
  return result;
};

/**
 * `GET /policies?scope=global`, which no owner or user filter narrows; a
 * `organization_id` names the organization the read is authorized on.
 */
const listGlobalPolicies = async (args: {
  ctx: AuthenticatedContext;
  filters: Record<string, string | undefined>;
  organizationPublicId?: string;
}): Promise<void> => {
  const { ctx } = args;
  for (const [field, value] of Object.entries(args.filters)) {
    if (value !== undefined) {
      throw new DomainError(
        'VALIDATION_FAILED',
        `scope=global and ${field} are mutually exclusive.`
      );
    }
  }
  const { publishedOnly } = await authorizeGlobalPolicies({
    ctx,
    action: 'policies:ListPolicies',
    organizationPublicId: args.organizationPublicId,
  });
  ctx.body = await listPolicies({
    scope: { owner: 'global', publishedOnly },
    ...parsePagination(ctx),
  });
};

/** What makes a policy list admin-only. */
const adminListCall = (userId: string | undefined): string => {
  return userId === undefined ? 'on no one project' : 'by user_id';
};

policiesRouter.get('/policies', async (ctx: Context) => {
  const action = 'policies:ListPolicies';
  const userId = parseStringQuery({ ctx, name: 'user_id' });
  const projectPublicId = parseStringQuery({ ctx, name: 'project_id' });
  const organizationPublicId = parseStringQuery({
    ctx,
    name: 'organization_id',
  });
  const scope = parseEnumQuery({ ctx, name: 'scope', allowed: ['global'] });
  requireAuth(ctx);

  if (scope === 'global') {
    await listGlobalPolicies({
      ctx,
      filters: { project_id: projectPublicId, user_id: userId },
      organizationPublicId,
    });
    return;
  }

  if (organizationPublicId !== undefined) {
    if (projectPublicId !== undefined)
      throw refuseOrganizationWith('project_id');
    if (userId !== undefined) throw refuseOrganizationWith('user_id');
    const group = await authorizeOrganizationPolicy({
      ctx,
      organizationPublicId,
      action,
    });
    ctx.body = await listPolicies({
      scope: { owner: 'any' },
      organizationId: group.id as number,
      ...parsePagination(ctx),
    });
    return;
  }

  if (userId !== undefined || !targetsProject({ ctx, projectPublicId })) {
    await requireAdmin(ctx, action, null, adminListCall(userId));
  }
  const projectIds =
    projectPublicId !== undefined || !ctx.authUser.unrestricted
      ? await requireProjectAccess({
          ctx,
          projectPublicId,
          action,
          resourceType: 'policy',
        })
      : undefined;
  if (projectIds === undefined) {
    await requireAdmin(ctx, action, null, adminListCall(userId));
  }

  ctx.body = await listPolicies({
    scope: { owner: 'any' },
    userId,
    projectIds,
    ...parsePagination(ctx),
  });
});

policiesRouter.post('/policies', async (ctx: Context) => {
  const action = 'policies:CreatePolicy';
  const body = ctx.request.body as {
    project_id?: string;
    organization_id?: string;
    name?: string;
    description?: string;
    document?: object;
    published?: boolean;
  };
  requireAuth(ctx);

  let project: { id: number; publicId: string } | undefined;
  let organization: { id: number; publicId: string } | undefined;
  if (body.organization_id !== undefined) {
    if (body.project_id !== undefined)
      throw refuseOrganizationWith('project_id');
    const group = await authorizeOrganizationPolicy({
      ctx,
      organizationPublicId: body.organization_id,
      action,
    });
    organization = {
      id: group.id as number,
      publicId: group.publicId as string,
    };
  } else if (targetsProject({ ctx, projectPublicId: body.project_id })) {
    project = {
      id: await resolveWriteProjectId({
        ctx,
        projectPublicId: body.project_id,
        action,
        resourceType: 'policy',
      }),
      publicId: resolveWriteProjectPublicId({
        ctx,
        projectPublicId: body.project_id,
      }),
    };
  } else {
    await authorizeGlobalPolicies({ ctx, action });
  }

  ctx.status = 201;
  ctx.body = throwIfInvalid(
    await createPolicy({
      name: body.name,
      description: body.description,
      document: body.document as PolicyDocument,
      published: body.published,
      project,
      organization,
      writerUnrestricted: ctx.authUser.unrestricted,
    })
  );
});

policiesRouter.get('/policies/:policy_id', async (ctx: Context) => {
  await authorizePolicy({
    ctx,
    action: 'policies:GetPolicy',
    onDenied: 'hide',
  });
  const policy = await getPolicy({ policyId: ctx.params.policy_id });

  if (!policy) throw policyNotFound(ctx.params.policy_id);

  ctx.body = policy;
});

policiesRouter.put('/policies/:policy_id', async (ctx: Context) => {
  await authorizePolicy({
    ctx,
    action: 'policies:UpdatePolicy',
    onDenied: 'refuse',
  });
  requireAuth(ctx);
  const { name, description, document, published } = ctx.request.body as {
    name?: string;
    description?: string;
    document: object;
    published?: boolean;
  };

  ctx.body = throwIfInvalid(
    await updatePolicy({
      policyId: ctx.params.policy_id,
      name,
      description,
      document: document as PolicyDocument,
      published,
      writerPolicies: ctx.authUser.getLabeledPolicies,
      writerUnrestricted: ctx.authUser.unrestricted,
    })
  );
});

policiesRouter.delete('/policies/:policy_id', async (ctx: Context) => {
  await authorizePolicy({
    ctx,
    action: 'policies:DeletePolicy',
    onDenied: 'refuse',
  });
  await deletePolicy({ policyId: ctx.params.policy_id });

  ctx.status = 204;
});

registerSystemTagRoutes({
  router: policiesRouter,
  path: '/policies/:policy_id/system-tags',
  resolve: async ({ ctx }) => {
    await authorizePolicy({
      ctx,
      action: 'policies:UpdatePolicy',
      onDenied: 'refuse',
    });
    const policyId: string = ctx.params.policy_id;
    if ((await findPolicyScope({ policyId })) === null) {
      throw policyNotFound(policyId);
    }
    return policyId;
  },
  action: 'policies:UpdatePolicySystemTags',
  target: ({ resource }) => {
    return { type: 'policy', publicId: resource };
  },
});

export { policiesRouter };
