import { Router } from '@ttoss/http-server';
import type { AuthUser, Context } from 'src/Context';
import { callerPrincipal, requestRefusal } from 'src/lib/authorizationDenial';
import {
  createFormation,
  deleteFormation,
  findFormationIdByName,
  type FormationAuthorizer,
  type FormationTemplate,
  listFormationEvents,
  listFormations,
  parseFormationTemplateInput,
  planFormation,
  planResultToWire,
  planTargetFormationId,
  updateFormation,
  validateFormationTemplateAsync,
} from 'src/lib/formations';
import { leftOutWarnings } from 'src/lib/formationsConditions';
import {
  deployableTemplate,
  redeployableTemplate,
} from 'src/lib/formationsDeployTemplate';
import { missingParameterErrors } from 'src/lib/formationsHelpers';
import { parameterValueErrors } from 'src/lib/formationsParameters';
import type { FormationAuthorizationRequest } from 'src/lib/formationsTypes';
import { namesRequestTag } from 'src/lib/iamConditionKeys';
import { senderOf } from 'src/lib/identifiedPrincipal';
import { itemCheckContext } from 'src/lib/itemActionKeys';
import { readNullableMetadataBag } from 'src/lib/metadataBag';
import { projectPathSrn, projectSrn } from 'src/lib/srnNames';
import { readStructuredQuery } from 'src/lib/structuredFilter';
import { readStepTagBags } from 'src/lib/systemTaggedRecords';
import { buildRequestTagContext } from 'src/lib/tags';
import { admitAuthorized } from 'src/middleware/admission';
import { recordAuthorizationDecision } from 'src/middleware/audit';

import {
  assertStaticMetadata,
  authorizeFormation,
  type DeployBody,
  type DeployScope,
  deployScope,
  formationActorOf,
} from './formationAccess';
import {
  credentialProjectPublicId,
  parsePagination,
  requireAuth,
  resolveWriteProjectId,
  resolveWriteProjectPublicId,
} from './helpers';
import { resolveListScope } from './listScope';
import { registerSystemTagRoutes } from './tagRoutes';

export const formationsRouter = new Router<Context>();

/**
 * A tag whose value is computed is known only after this check, so a policy
 * conditioning on that key cannot be evaluated: the write is refused rather
 * than letting the condition read an absent key.
 */
const writesUnknownRequestTag = async (args: {
  ctx: Context & { authUser: AuthUser };
  projectPublicId: string;
  request: FormationAuthorizationRequest;
}): Promise<boolean> => {
  const keys = args.request.computedRequestTagKeys ?? [];
  if (keys.length === 0) return false;
  return namesRequestTag({
    sets: await args.ctx.authUser.getPolicies(args.projectPublicId),
    keys,
  });
};

/** The name a refusal gives the resource: by its physical id, never by where that leads. */
const refusedName = (args: {
  projectPublicId: string;
  request: FormationAuthorizationRequest;
  resource: string;
}): string => {
  const { namedId, type } = args.request.target;
  return namedId === undefined
    ? args.resource
    : projectSrn({ projectId: args.projectPublicId, type, id: namedId });
};

/**
 * Answers the per-resource authorization questions the deploy path asks, for
 * one request and one project.
 *
 * A closure rather than a threaded `Context`: the lib layer stays free of the
 * request, and every decision is recorded here — a Deny that silently failed to
 * apply left no audit entry distinguishing it from a Deny that was honoured,
 * which is what made the gap invisible.
 */
const formationAuthorizer = (args: {
  ctx: Context & { authUser: AuthUser };
  projectPublicId: string;
}): FormationAuthorizer => {
  const { authUser } = args.ctx;
  return {
    check: async (request) => {
      // A path-addressed resource is asked on its name and its path alias, as
      // its REST routes ask; a refusal names the alias only when no id is known.
      const { namedId: _namedId, path, ...target } = request.target;
      const name = projectSrn({ projectId: args.projectPublicId, ...target });
      const alias =
        path === undefined
          ? null
          : projectPathSrn({ projectId: args.projectPublicId, path });
      const resource = target.id === undefined ? (alias ?? name) : name;
      const unknownTag = await writesUnknownRequestTag({ ...args, request });
      const allowed =
        !unknownTag &&
        (await authUser.isAllowed({
          projectPublicId: args.projectPublicId,
          action: request.action,
          resource: name,
          resources: alias ? [alias] : [],
          resourceType: target.type,
          context: itemCheckContext({
            resourceType: target.type,
            resourceId: target.id,
            context: buildRequestTagContext(request.requestTags ?? {}),
          }),
          ...(await readStepTagBags({
            steps: [...(target.parent ? [target.parent] : []), target],
          })),
        }));

      recordAuthorizationDecision(args.ctx, {
        action: request.action,
        allowed,
      });

      if (allowed) return { allowed, resource };
      return {
        allowed,
        resource: refusedName({ ...args, request, resource }),
        refusal: unknownTag
          ? { principal: callerPrincipal(authUser), denial: null }
          : requestRefusal({ authUser, action: request.action, resource }),
      };
    },
  };
};
formationsRouter.post('/formations/validate', async (ctx: Context) => {
  requireAuth(ctx);
  await admitAuthorized(ctx, 'formations:ValidateFormation');

  const body = ctx.request.body as {
    template?: unknown;
    parameters?: Record<string, string>;
  };
  const parsedTemplate = parseFormationTemplateInput(body.template);
  const validation = await validateFormationTemplateAsync({
    template: parsedTemplate,
    projectPublicId: credentialProjectPublicId(ctx.authUser) ?? null,
  });

  if (validation.valid && body.parameters !== undefined) {
    const errors = [
      ...missingParameterErrors({
        template: parsedTemplate as FormationTemplate,
        provided: body.parameters,
        forUpdate: false,
      }),
      ...parameterValueErrors(
        parsedTemplate as FormationTemplate,
        body.parameters
      ),
    ];
    if (errors.length > 0) {
      validation.valid = false;
      validation.errors.push(...errors);
    }
  }

  if (validation.valid) {
    validation.warnings.push(
      ...leftOutWarnings({
        template: parsedTemplate as FormationTemplate,
        parameters: body.parameters,
      })
    );
  }

  ctx.body = validation;
});

formationsRouter.post('/formations/plan', async (ctx: Context) => {
  requireAuth(ctx);
  const body = ctx.request.body as {
    project_id?: string;
    formation_id?: string;
    name?: string;
    template?: unknown;
    parameters?: Record<string, string>;
  };
  const targetProjectId = await resolveWriteProjectId({
    ctx,
    projectPublicId: body.project_id,
    action: 'formations:PlanFormation',
    resourceType: 'formation',
  });
  const projectPublicId = resolveWriteProjectPublicId({
    ctx,
    projectPublicId: body.project_id,
  });
  const formationId = await planTargetFormationId({
    projectId: Number(targetProjectId),
    formationId: body.formation_id,
    name: body.name,
  });
  const parsedTemplate = await deployableTemplate({
    input: body.template,
    parameters: body.parameters,
    projectPublicId,
    stored: { formationId, projectId: Number(targetProjectId) },
  });

  const plan = await planFormation({
    projectId: Number(targetProjectId),
    projectPublicId,
    template: parsedTemplate,
    formationId,
    parameters: body.parameters,
    authorize: formationAuthorizer({ ctx, projectPublicId }),
    sender: () => {
      return senderOf(ctx.authUser);
    },
  });
  ctx.body = planResultToWire(plan);
});

const createFromBody = async (args: {
  ctx: Context & { authUser: AuthUser };
  body: DeployBody;
  scope: DeployScope;
  action: string;
}) => {
  const { ctx, body, scope } = args;
  const { projectPublicId } = scope;
  return createFormation({
    projectId: scope.projectId,
    name: body.name,
    template: await deployableTemplate({
      input: body.template,
      parameters: body.parameters,
      projectPublicId,
    }),
    metadata: scope.metadata ?? undefined,
    parameters: body.parameters,
    authorize: formationAuthorizer({ ctx, projectPublicId }),
    actor: formationActorOf({ ctx, action: args.action }),
  });
};

/** Updates the formation `formationId` names, holding `name` in the project. */
const updateFromBody = async (args: {
  ctx: Context & { authUser: AuthUser };
  body: DeployBody;
  scope: DeployScope;
  formationId: string;
}) => {
  const { ctx, body, scope, formationId } = args;
  const { projectPublicId } = scope;
  await authorizeFormation({
    ctx,
    action: 'formations:ApplyFormation',
    id: formationId,
  });
  return updateFormation({
    id: formationId,
    template: await redeployableTemplate({
      input: body.template,
      parameters: body.parameters,
      projectPublicId,
      formationId,
    }),
    metadata: scope.metadata,
    parameters: body.parameters,
    authorize: formationAuthorizer({ ctx, projectPublicId }),
    actor: formationActorOf({ ctx, action: 'formations:ApplyFormation' }),
  });
};

formationsRouter.post('/formations/apply', async (ctx: Context) => {
  requireAuth(ctx);
  const body = ctx.request.body as DeployBody;
  const scope = await deployScope({
    ctx,
    body,
    action: 'formations:ApplyFormation',
  });

  const formationId = await findFormationIdByName({
    projectId: scope.projectId,
    name: body.name,
  });
  if (formationId !== null) {
    ctx.body = await updateFromBody({ ctx, body, scope, formationId });
    return;
  }
  const created = await createFromBody({
    ctx,
    body,
    scope,
    action: 'formations:ApplyFormation',
  });
  ctx.status = 201;
  ctx.body = created;
});

formationsRouter.post('/formations', async (ctx: Context) => {
  requireAuth(ctx);
  const body = ctx.request.body as DeployBody;
  const scope = await deployScope({
    ctx,
    body,
    action: 'formations:CreateFormation',
  });

  const created = await createFromBody({
    ctx,
    body,
    scope,
    action: 'formations:CreateFormation',
  });
  ctx.status = 201;
  ctx.body = created;
});

formationsRouter.get('/formations', async (ctx: Context) => {
  requireAuth(ctx);

  const { projectIds } = await resolveListScope({
    ctx,
    action: 'formations:ListFormations',
    resourceType: 'formation',
    projectSelector: 'optional',
  });

  ctx.body = await listFormations({
    projectIds,
    metadata: readStructuredQuery({ name: 'metadata', query: ctx.query }),
    ...parsePagination(ctx),
  });
});

formationsRouter.get('/formations/:formation_id', async (ctx: Context) => {
  requireAuth(ctx);
  const formation = await authorizeFormation({
    ctx,
    action: 'formations:GetFormation',
    id: ctx.params.formation_id,
  });

  ctx.body = formation;
});

formationsRouter.put('/formations/:formation_id', async (ctx: Context) => {
  requireAuth(ctx);
  const formation = await authorizeFormation({
    ctx,
    action: 'formations:UpdateFormation',
    id: ctx.params.formation_id,
  });

  const body = ctx.request.body as {
    template?: unknown;
    metadata?: unknown;
    parameters?: Record<string, string>;
  };

  const metadata = readNullableMetadataBag(body.metadata);
  assertStaticMetadata(metadata);

  const parsedTemplate = await redeployableTemplate({
    input: body.template,
    parameters: body.parameters,
    projectPublicId: formation.project_id,
    formationId: formation.id,
  });

  const updated = await updateFormation({
    id: ctx.params.formation_id,
    template: parsedTemplate,
    metadata,
    parameters: body.parameters,
    authorize: formationAuthorizer({
      ctx,
      projectPublicId: formation.project_id,
    }),
    actor: formationActorOf({ ctx, action: 'formations:UpdateFormation' }),
  });

  ctx.body = updated;
});

formationsRouter.delete('/formations/:formation_id', async (ctx: Context) => {
  requireAuth(ctx);
  const formation = await authorizeFormation({
    ctx,
    action: 'formations:DeleteFormation',
    id: ctx.params.formation_id,
  });

  const result = await deleteFormation({
    id: ctx.params.formation_id,
    authorize: formationAuthorizer({
      ctx,
      projectPublicId: formation.project_id,
    }),
    actor: formationActorOf({ ctx, action: 'formations:DeleteFormation' }),
  });
  ctx.status = 200;
  ctx.body = result;
});

formationsRouter.get(
  '/formations/:formation_id/events',
  async (ctx: Context) => {
    await authorizeFormation({
      ctx,
      action: 'formations:ListFormationEvents',
      id: ctx.params.formation_id,
    });

    ctx.body = await listFormationEvents({
      formationId: ctx.params.formation_id,
      ...parsePagination(ctx),
    });
  }
);

registerSystemTagRoutes({
  router: formationsRouter,
  path: '/formations/:formation_id/system-tags',
  resolve: async ({ ctx }) => {
    const formation = await authorizeFormation({
      ctx,
      action: 'formations:UpdateFormation',
      id: ctx.params.formation_id,
    });
    return formation.id;
  },
  action: 'formations:UpdateFormationSystemTags',
  target: ({ resource }) => {
    return { type: 'formation', publicId: resource };
  },
});
