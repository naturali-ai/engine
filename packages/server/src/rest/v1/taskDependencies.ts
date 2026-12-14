import { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import { emptyPage } from 'src/lib/pagination';
import {
  type DependencyTarget,
  dependencyTargetOf,
  dependencyTargetOfId,
} from 'src/lib/taskDecisionDependencies';
import {
  addTaskDependency,
  DEPENDENCY_OTHER_END,
  type DependencyDirection,
  listTaskDependencies,
  removeTaskDependency,
} from 'src/lib/taskDependencies';

import { parsePagination, requireAuth } from './helpers';
import { compileReadPolicy } from './readPolicy';
import { assertTaskWithinPins, authorizeTask } from './taskAccess';
import { principalFromCtx } from './tasks';

const taskDependenciesRouter = new Router<Context>();

/** A task end is confined by the call's pins; a decision end has none. */
const assertTargetWithinPins = async (args: {
  ctx: Context;
  dependsOn: DependencyTarget;
}): Promise<void> => {
  if (!('taskId' in args.dependsOn)) return;
  await assertTaskWithinPins({ ctx: args.ctx, id: args.dependsOn.taskId });
};

/**
 * @openapi
 * Managed via packages/server/src/rest/openapi/v1/tasks.yaml
 */
taskDependenciesRouter.post(
  '/tasks/:task_id/dependencies',
  async (ctx: Context) => {
    await authorizeTask({
      ctx,
      action: 'tasks:UpdateTaskDependencies',
      id: ctx.params.task_id,
    });
    const body = ctx.request.body as {
      depends_on_task_id?: unknown;
      depends_on_decision_id?: unknown;
      kind?: string;
      note?: string | null;
    };
    const dependsOn = dependencyTargetOf({
      dependsOnTaskId: body.depends_on_task_id,
      dependsOnDecisionId: body.depends_on_decision_id,
    });
    await assertTargetWithinPins({ ctx, dependsOn });
    const { dependency, created } = await addTaskDependency({
      taskId: ctx.params.task_id,
      dependsOn,
      kind: body.kind,
      note: body.note ?? null,
      principal: principalFromCtx(ctx),
    });
    ctx.status = created ? 201 : 200;
    ctx.body = dependency;
  }
);

/**
 * One direction of a task's edges, each shown only when the caller may read
 * the task at its other end.
 */
const listEdges = async (args: {
  ctx: Context;
  direction: DependencyDirection;
}) => {
  const { ctx } = args;
  const task = await authorizeTask({
    ctx,
    action: 'tasks:GetTask',
    id: ctx.params.task_id,
  });
  requireAuth(ctx);
  const { where: policyWhere, hasAccess } = await compileReadPolicy({
    ctx,
    projectPublicId: task.project_id,
    projectIds: undefined,
    action: 'tasks:GetTask',
    resourceType: 'task',
    columnRoot: DEPENDENCY_OTHER_END[args.direction],
  });
  if (!hasAccess) return emptyPage(parsePagination(ctx));
  return listTaskDependencies({
    taskId: ctx.params.task_id,
    direction: args.direction,
    policyWhere,
    ...parsePagination(ctx),
  });
};

taskDependenciesRouter.get(
  '/tasks/:task_id/dependencies',
  async (ctx: Context) => {
    ctx.body = await listEdges({ ctx, direction: 'dependencies' });
  }
);

taskDependenciesRouter.get(
  '/tasks/:task_id/dependents',
  async (ctx: Context) => {
    ctx.body = await listEdges({ ctx, direction: 'dependents' });
  }
);

taskDependenciesRouter.delete(
  '/tasks/:task_id/dependencies/:depends_on_task_id',
  async (ctx: Context) => {
    await authorizeTask({
      ctx,
      action: 'tasks:UpdateTaskDependencies',
      id: ctx.params.task_id,
    });
    const dependsOn = dependencyTargetOfId(ctx.params.depends_on_task_id);
    await assertTargetWithinPins({ ctx, dependsOn });
    await removeTaskDependency({ taskId: ctx.params.task_id, dependsOn });
    ctx.status = 204;
  }
);

export { taskDependenciesRouter };
