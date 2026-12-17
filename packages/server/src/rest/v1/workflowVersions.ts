import { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import { DomainError } from 'src/errors';
import {
  getWorkflowVersion,
  listWorkflowVersions,
  restoreWorkflowVersion,
} from 'src/lib/workflowVersions';

import {
  parsePagination,
  requestPrincipalFromCtx,
  requireAuth,
} from './helpers';
import { authorizeWorkflow } from './workflowAccess';

/**
 * Workflow state-machine version history.
 *
 * Versions are never written through this router: they are archived by the
 * shared workflow write path, so this surface is read-only apart from `restore`,
 * which expresses itself as an ordinary workflow update carrying an archived
 * definition.
 *
 * A separate router, mounted onto `workflowsRouter`, mirroring how
 * `orchestrationVersions.ts` hangs off the orchestrations router.
 */
export const workflowVersionsRouter = new Router<Context>();

/** Path-param `{version}` is a version *number*, not a public ID. */
const parseVersionParam = (raw: string): number => {
  const version = Number(raw);
  if (!Number.isInteger(version) || version < 1) {
    throw new DomainError(
      'VALIDATION_FAILED',
      'version must be a positive integer.'
    );
  }
  return version;
};

/**
 * @openapi
 * Managed via packages/server/src/rest/openapi/v1/workflows.yaml
 */
workflowVersionsRouter.get(
  '/workflows/:workflow_id/versions',
  async (ctx: Context) => {
    const { id: workflowId } = await authorizeWorkflow({
      ctx,
      action: 'workflows:ListWorkflowVersions',
    });

    ctx.body = await listWorkflowVersions({
      workflowId,
      ...parsePagination(ctx),
    });
  }
);

workflowVersionsRouter.get(
  '/workflows/:workflow_id/versions/:version',
  async (ctx: Context) => {
    const { id: workflowId } = await authorizeWorkflow({
      ctx,
      action: 'workflows:GetWorkflowVersion',
    });

    ctx.body = await getWorkflowVersion({
      workflowId,
      version: parseVersionParam(ctx.params['version'] as string),
    });
  }
);

workflowVersionsRouter.post(
  '/workflows/:workflow_id/versions/:version/restore',
  async (ctx: Context) => {
    const { id: workflowId } = await authorizeWorkflow({
      ctx,
      action: 'workflows:RestoreWorkflowVersion',
    });
    requireAuth(ctx);

    const body = ctx.request.body as { label?: unknown };

    ctx.body = await restoreWorkflowVersion({
      workflowId,
      version: parseVersionParam(ctx.params['version'] as string),
      label: typeof body.label === 'string' ? body.label : undefined,
      createdBy: requestPrincipalFromCtx(ctx),
      writer: ctx.authUser,
    });
  }
);
