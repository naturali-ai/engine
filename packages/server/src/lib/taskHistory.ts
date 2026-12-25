import { db } from 'src/db';

import { notFound } from '../errors';
import { type ActsFor, actsForColumns, servedActsFor } from './actsFor';
import type { Transaction } from './dbTransaction';
import { paginatedList } from './pagination';
import type { TaskPrincipal } from './tasks';

type TaskHistoryRow = Omit<
  NonNullable<Parameters<typeof db.TaskTransition.create>[0]>,
  'actsForType' | 'actsForId'
> & { taskId: number };

/**
 * The one writer of a task's history. History lists by `createdAt`, so each row
 * is stamped strictly after the task's latest one: two rows in one millisecond
 * would otherwise list in public-id order, which is random. `actsFor` is
 * required so every writer states whom the move was made for.
 */
export const appendTaskHistory = async (args: {
  row: TaskHistoryRow;
  actsFor: ActsFor | null;
  transaction?: Transaction;
}): Promise<void> => {
  const latest = await db.TaskTransition.findOne({
    where: { taskId: args.row.taskId },
    order: [['createdAt', 'DESC']],
    attributes: ['createdAt'],
    transaction: args.transaction,
  });
  const now = Date.now();
  const floor = latest ? latest.createdAt.getTime() + 1 : now;
  const createdAt = new Date(Math.max(now, floor));
  await db.TaskTransition.create(
    {
      ...args.row,
      ...actsForColumns(args.actsFor),
      createdAt,
    },
    { transaction: args.transaction }
  );
};

export const getTaskHistory = async (args: {
  id: string;
  limit?: number;
  cursor?: string;
}) => {
  const task = await db.Task.findOne({ where: { publicId: args.id } });
  if (!task) {
    throw notFound({ noun: 'Task', id: args.id, code: 'TASK_NOT_FOUND' });
  }
  return paginatedList({
    limit: args.limit,
    cursor: args.cursor,
    filters: { id: args.id },
    where: { taskId: task.id as number },
    order: [['createdAt', 'ASC']],
    model: db.TaskTransition,
    query: ({ where, limit, order }) => {
      return db.TaskTransition.findAll({ where, limit, order });
    },
    map: (row) => {
      return {
        id: row.publicId,
        task_id: task.publicId,
        from_state: row.fromState,
        to_state: row.toState,
        transition: row.transition,
        principal_type: row.principalType,
        principal_id: row.principalId,
        acts_for: servedActsFor({ type: row.actsForType, id: row.actsForId }),
        generation_id: row.generationId,
        orchestration_run_id: row.orchestrationRunId,
        tool_id: row.toolId,
        unblocking_task: row.unblockingTask ?? null,
        unblocking_decision: row.unblockingDecision ?? null,
        unholding_task: row.unholdingTask ?? null,
        note: row.note,
        from_workflow_version: row.fromWorkflowVersion ?? null,
        to_workflow_version: row.toWorkflowVersion ?? null,
        link: row.link ?? null,
        created_at: row.createdAt,
      };
    },
  });
};

/** The first entry of a task: its entry state, from no state. */
export const appendCreationHistory = (args: {
  taskId: number;
  entryState: { name: string };
  principal: TaskPrincipal;
  transaction: Transaction;
}) => {
  return appendTaskHistory({
    row: {
      taskId: args.taskId,
      fromState: null,
      toState: args.entryState.name,
      transition: null,
      principalType: args.principal.kind,
      principalId: args.principal.id,
      generationId: null,
      orchestrationRunId: null,
      note: null,
    },
    actsFor: args.principal.actsFor,
    transaction: args.transaction,
  });
};
