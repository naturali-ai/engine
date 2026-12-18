import { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import { readTagBag } from 'src/lib/tags';
import {
  createWorkflow,
  deleteWorkflow,
  listWorkflows,
  updateWorkflow,
  type WorkflowState,
  type WorkflowTransition,
} from 'src/lib/workflows';
import { workflowCollectionToCamel } from 'src/lib/workflowsValidation';

import {
  parsePagination,
  requestPrincipalFromCtx,
  requireAuth,
  resolveWriteProjectId,
  writePreconditionOf,
} from './helpers';
import { resolveListScope } from './listScope';
import { declareBodyTags, registerSystemTagRoutes } from './tagRoutes';
import { authorizeWorkflow } from './workflowAccess';
import { workflowMigrationsRouter } from './workflowMigrations';
import { workflowVersionsRouter } from './workflowVersions';

const workflowsRouter = new Router<Context>();

/** The tag to attach to the version a write creates, when one was given. */
const parseVersionLabel = (raw: unknown): string | undefined => {
  return typeof raw === 'string' ? raw : undefined;
};

/**
 * @openapi
 * Managed via packages/server/src/rest/openapi/v1/workflows.yaml
 */
workflowsRouter.get('/workflows', async (ctx: Context) => {
  requireAuth(ctx);
  const { projectIds } = await resolveListScope({
    ctx,
    action: 'workflows:ListWorkflows',
    resourceType: 'workflow',
    projectSelector: 'optional',
  });
  ctx.body = await listWorkflows({
    projectIds,
    ...parsePagination(ctx),
  });
});

workflowsRouter.get('/workflows/:workflow_id', async (ctx: Context) => {
  requireAuth(ctx);
  const workflow = await authorizeWorkflow({
    ctx,
    action: 'workflows:GetWorkflow',
  });

  ctx.body = workflow;
});

workflowsRouter.post('/workflows', async (ctx: Context) => {
  requireAuth(ctx);
  declareBodyTags(ctx);
  const body = ctx.request.body as {
    project_id?: string;
    name: string;
    description?: string | null;
    states: unknown;
    transitions: unknown;
    payload_schema?: object | null;
    version_label?: unknown;
    tags?: unknown;
  };

  const projectId = await resolveWriteProjectId({
    ctx,
    projectPublicId: body.project_id,
    action: 'workflows:CreateWorkflow',
    resourceType: 'workflow',
  });
  const workflow = await createWorkflow({
    projectId,
    name: body.name,
    description: body.description,
    // The request schema requires both as arrays.
    states: workflowCollectionToCamel<WorkflowState>(body.states)!,
    transitions: workflowCollectionToCamel<WorkflowTransition>(
      body.transitions
    )!,
    payloadSchema: body.payload_schema,
    tags: readTagBag(body.tags),
    versionLabel: parseVersionLabel(body.version_label),
    createdBy: requestPrincipalFromCtx(ctx),
  });

  ctx.status = 201;
  ctx.body = workflow;
});

workflowsRouter.patch('/workflows/:workflow_id', async (ctx: Context) => {
  requireAuth(ctx);
  declareBodyTags(ctx);
  await authorizeWorkflow({
    ctx,
    action: 'workflows:UpdateWorkflow',
  });

  const body = ctx.request.body as {
    name?: string;
    description?: string | null;
    states?: unknown;
    transitions?: unknown;
    payload_schema?: object | null;
    version_label?: unknown;
    tags?: unknown;
  };

  ctx.body = await updateWorkflow({
    id: ctx.params.workflow_id,
    name: body.name,
    description: body.description,
    states: workflowCollectionToCamel<WorkflowState>(body.states),
    transitions: workflowCollectionToCamel<WorkflowTransition>(
      body.transitions
    ),
    payloadSchema: body.payload_schema,
    tags: readTagBag(body.tags),
    versionLabel: parseVersionLabel(body.version_label),
    expectedVersion: writePreconditionOf(ctx),
    createdBy: requestPrincipalFromCtx(ctx),
  });
});

workflowsRouter.delete('/workflows/:workflow_id', async (ctx: Context) => {
  requireAuth(ctx);
  await authorizeWorkflow({
    ctx,
    action: 'workflows:DeleteWorkflow',
  });

  await deleteWorkflow({ id: ctx.params.workflow_id });
  ctx.status = 204;
});

registerSystemTagRoutes({
  router: workflowsRouter,
  path: '/workflows/:workflow_id/system-tags',
  resolve: async ({ ctx }) => {
    const workflow = await authorizeWorkflow({
      ctx,
      action: 'workflows:UpdateWorkflow',
    });
    return workflow.id;
  },
  action: 'workflows:UpdateWorkflowSystemTags',
  target: ({ resource }) => {
    return { type: 'workflow', publicId: resource };
  },
});

// The version-history surface lives in its own file and hangs off this router,
// mirroring `orchestrationVersions.ts` under the orchestrations router.
workflowsRouter.use(workflowVersionsRouter.routes());
workflowsRouter.use(workflowVersionsRouter.allowedMethods());
workflowsRouter.use(workflowMigrationsRouter.routes());
workflowsRouter.use(workflowMigrationsRouter.allowedMethods());

export { workflowsRouter };
