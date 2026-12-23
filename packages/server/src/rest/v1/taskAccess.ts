import type { Context } from 'src/Context';
import { notFound } from 'src/errors';
import { callerDenied } from 'src/lib/authorizationDenial';
import { projectSrn } from 'src/lib/srnNames';
import { resourceTagCheck } from 'src/lib/tags';
import { TASK_TRANSITION_ACTION, transitionContext } from 'src/lib/taskChecks';
import { findTask, getTask } from 'src/lib/tasks';
import { findWorkflow } from 'src/lib/workflows';

import { requireAuth } from './helpers';
import { requireAllowed } from './resourceAccess';
import { resourcePins } from './resourcePins';

/**
 * The pins `listTasks` declares (`workflow_id`), confining every
 * `/tasks/{task_id}` route: a `builtin` tool presetting one reaches no task
 * outside it, whatever action it calls.
 */
export const taskPins = resourcePins({ listOperation: 'listTasks' });

type TaskAction =
  | 'tasks:GetTask'
  | 'tasks:UpdateTask'
  | 'tasks:DeleteTask'
  | 'tasks:MigrateTask'
  | 'tasks:PauseTask'
  | 'tasks:ResumeTask'
  | 'tasks:SetTaskPriority'
  | 'tasks:SetTaskHold'
  | 'tasks:UpdateTaskDependencies'
  | 'tasks:UpdateTaskLinks';

const taskNotFound = (id: string) => {
  return () => {
    return notFound({ noun: 'Task', id, code: 'TASK_NOT_FOUND' });
  };
};

const taskSrn = (task: {
  id: string;
  project_id?: string | null;
  workflow_id?: string | null;
}): string => {
  return projectSrn({
    projectId: task.project_id!,
    type: 'task',
    parent: { type: 'workflow', id: task.workflow_id! },
    id: task.id,
  });
};

type TaggedTask = {
  workflow_id?: string | null;
  tags: Record<string, string>;
  system_tags: Record<string, string>;
};

/** A task's bags and its workflow's: each node of its name decides on its own. */
const taskTagCheck = async (task: TaggedTask & { id: string }) => {
  const workflow = await findWorkflow({ id: task.workflow_id! });
  if (!workflow) throw taskNotFound(task.id)();
  return resourceTagCheck({
    resourceType: 'task',
    tags: task.tags,
    systemTags: task.system_tags,
    parent: { tags: workflow.tags, systemTags: workflow.system_tags },
  });
};

/** A transition's check names the transition: `tasks:Transition` is read on it. */
type TaskAccess = { action: TaskAction } | { transition: string };

const checkOf = (
  access: TaskAccess
): { action: string; context?: Record<string, string> } => {
  if ('action' in access) return { action: access.action };
  return {
    action: TASK_TRANSITION_ACTION,
    context: transitionContext({ transition: access.transition }),
  };
};

/**
 * The one entry of every by-id task route: loads the task, authorizes
 * `action` on it, and answers `404` for a task outside the call's pins.
 */
export const authorizeTask = async (
  args: TaskAccess & { ctx: Context; id: string }
) => {
  requireAuth(args.ctx);
  const task = await getTask({ id: args.id });
  const { context, ...bags } = await taskTagCheck(task);
  const check = checkOf(args);
  await requireAllowed({
    ctx: args.ctx,
    check: {
      projectPublicId: task.project_id!,
      action: check.action,
      context: { ...context, ...check.context },
      resource: taskSrn(task),
      ...bags,
    },
    notFound: taskNotFound(args.id)(),
  });
  return taskPins.assertItem({
    ctx: args.ctx,
    item: task,
    notFound: taskNotFound(args.id),
  });
};

/**
 * Whether the caller may fire `transition` on `task`: what listing the task's
 * transitions answers per transition, as firing it would check.
 */
export const mayFireTransition = (args: {
  ctx: Context;
  task: TaggedTask & { id: string; project_id?: string | null };
}) => {
  const tagCheck = taskTagCheck(args.task);
  return async (transition: string): Promise<boolean> => {
    const { context, ...bags } = await tagCheck;
    return args.ctx.authUser!.isAllowed({
      projectPublicId: args.task.project_id!,
      action: TASK_TRANSITION_ACTION,
      context: { ...context, ...transitionContext({ transition }) },
      resource: taskSrn(args.task),
      ...bags,
    });
  };
};

/**
 * The other end of a dependency, held to the call's pins only: whether it
 * exists, and in which project, is the dependency lib's answer.
 */
export const assertTaskWithinPins = async (args: {
  ctx: Context;
  id: string;
}): Promise<void> => {
  if (!taskPins.isPinned(args.ctx)) return;
  taskPins.assertItem({
    ctx: args.ctx,
    item: await findTask({ id: args.id }),
    notFound: taskNotFound(args.id),
  });
};

/**
 * Refuses a caller who may not fire `transition` on the task: approving the
 * approval it parked needs what firing it does. A deleted task parks nothing.
 */
export const assertMayFireTransition = async (args: {
  ctx: Context;
  taskId: string;
  transition: string;
}): Promise<void> => {
  const task = await findTask({ id: args.taskId });
  if (
    !task ||
    (await mayFireTransition({ ctx: args.ctx, task })(args.transition))
  ) {
    return;
  }
  throw callerDenied({
    authUser: args.ctx.authUser!,
    action: TASK_TRANSITION_ACTION,
    resource: taskSrn(task),
  });
};
