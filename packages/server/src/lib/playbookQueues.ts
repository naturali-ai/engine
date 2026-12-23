import type { Transaction } from './dbTransaction';
import { countItems, enqueue, type Queue, type QueueItem } from './queue';

const LEASE_TTL_MS = 60_000;
const ATTEMPTS = 5;

/** How often a task or run an execution waits on is read again. */
export const PARKED_RECHECK_MS = 5 * 60 * 1000;

const EXECUTIONS = 'playbook_executions';

/**
 * Node executions, grouped by case and threaded by none: a case's independent
 * nodes run at once, and its lock orders their writes. A queued execution
 * waits while its case or project is paused; one started goes on, so a parked
 * one still settles. The handler decides what an interrupted one comes to.
 */
export const playbookExecutionQueue = {
  name: EXECUTIONS,
  attempts: ATTEMPTS,
  onInterrupted: 'repeat',
  leaseTtlMs: () => {
    return LEASE_TTL_MS;
  },
  join: `LEFT JOIN "playbook_executions" pe ON pe."id" = (CASE WHEN t."queue" = '${EXECUTIONS}' THEN (t."payload"->>'executionId')::integer END)
         LEFT JOIN "playbook_cases" pc ON pc."id" = pe."case_id"
         LEFT JOIN "projects" pp ON pp."id" = pc."project_id"`,
  due: `pe."status" IS DISTINCT FROM 'queued' OR (pc."pause_requested_at" IS NULL AND pp."paused_at" IS NULL)`,
} satisfies Queue;

/** Exports, grouped by case; the handler decides what an interrupted one comes to. */
export const playbookExportQueue = {
  name: 'playbook_exports',
  attempts: ATTEMPTS,
  onInterrupted: 'repeat',
  leaseTtlMs: () => {
    return LEASE_TTL_MS;
  },
} satisfies Queue;

/** Enqueues the execution; a no-op, answering false, while it has an item. */
export const enqueueExecution = async (args: {
  executionId: number;
  caseDbId: number;
  transaction?: Transaction;
}): Promise<boolean> => {
  const { id } = await enqueue({
    queue: playbookExecutionQueue,
    group: String(args.caseDbId),
    dedupeKey: String(args.executionId),
    payload: { executionId: args.executionId },
    transaction: args.transaction,
  });
  return id !== null;
};

export const enqueueExport = async (args: {
  exportId: number;
  caseDbId: number;
  transaction: Transaction;
}): Promise<void> => {
  await enqueue({
    queue: playbookExportQueue,
    group: String(args.caseDbId),
    dedupeKey: String(args.exportId),
    payload: { exportId: args.exportId },
    transaction: args.transaction,
  });
};

/** Whether a worker still holds or owes an export of the case. */
export const exportsPending = async (args: {
  caseDbId: number;
}): Promise<boolean> => {
  const items = await countItems({
    queue: playbookExportQueue,
    group: String(args.caseDbId),
  });
  return items > 0;
};

/** The record an item names; null for a payload that does not read. */
export const recordIdOf = (args: {
  item: QueueItem;
  key: 'executionId' | 'exportId';
}): number | null => {
  const id = args.item.payload[args.key];
  return typeof id === 'number' && Number.isInteger(id) ? id : null;
};
