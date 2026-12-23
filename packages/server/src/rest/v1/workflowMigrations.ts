import { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import { callerDenied } from 'src/lib/authorizationDenial';
import { projectSrn } from 'src/lib/srnNames';
import { resourceTagCheck } from 'src/lib/tags';
import {
  getWorkflowMigration,
  startWorkflowMigration,
} from 'src/lib/workflowMigrations';

import { requestPrincipalFromCtx, requireAuth } from './helpers';
import { authorizeWorkflow } from './workflowAccess';

/** Mounted onto `workflowsRouter`, like `workflowVersions.ts`. */
export const workflowMigrationsRouter = new Router<Context>();

/**
 * @openapi
 * Managed via packages/server/src/rest/openapi/v1/workflows.yaml
 */
workflowMigrationsRouter.post(
  '/workflows/:workflow_id/migrations',
  async (ctx: Context) => {
    const workflow = await authorizeWorkflow({
      ctx,
      action: 'workflows:MigrateWorkflowTasks',
    });
    requireAuth(ctx);
    const { authUser } = ctx;
    const body = ctx.request.body as {
      to_version: number;
      state_map?: Record<string, string>;
      wait?: boolean;
    };
    const { principalType, principalId, actsFor } =
      requestPrincipalFromCtx(ctx);

    ctx.status = 201;
    ctx.body = await startWorkflowMigration({
      workflowId: workflow.id,
      toVersion: body.to_version,
      stateMap: body.state_map,
      wait: body.wait === true,
      principal: { kind: principalType, id: principalId, actsFor },
      mayMigrate: async (task) => {
        const check = {
          action: 'tasks:MigrateTask',
          resource: projectSrn({
            projectId: workflow.project_id!,
            type: 'task',
            parent: { type: 'workflow', id: workflow.id },
            id: task.publicId,
          }),
        };
        const allowed = await authUser.isAllowed({
          projectPublicId: workflow.project_id!,
          ...check,
          ...resourceTagCheck({
            resourceType: 'task',
            tags: task.tags,
            systemTags: task.systemTags,
            parent: { tags: workflow.tags, systemTags: workflow.system_tags },
          }),
        });
        return allowed ? null : callerDenied({ authUser, ...check });
      },
    });
  }
);

workflowMigrationsRouter.get(
  '/workflows/:workflow_id/migrations/:migration_id',
  async (ctx: Context) => {
    const workflow = await authorizeWorkflow({
      ctx,
      action: 'workflows:GetWorkflowMigration',
    });
    ctx.body = await getWorkflowMigration({
      workflowId: workflow.id,
      id: ctx.params['migration_id'],
    });
  }
);
