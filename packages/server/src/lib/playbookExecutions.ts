import createDebug from 'debug';

import { db } from '../db';
import { DomainError, notFound } from '../errors';
import {
  type NaturaliEngineEvent,
  onEvent,
  retryOrRecordDrop,
} from './eventBus';
import type { OnBehalfOf } from './onBehalfOf';
import { paginatedList } from './pagination';
import { isParkedExecution } from './playbookCaseAutomation';
import {
  assertCaseAcceptsWork,
  caseDefinition,
  caseNodeStates,
  playbookCases,
  withLockedCase,
} from './playbookCases';
import { waitUntil } from './playbookCaseWait';
import type { PlaybookNode } from './playbookDefinition';
import { settleFromRun } from './playbookExecutionSettle';
import { caseAuthority } from './playbookExecutionWork';
import { executorInput } from './playbookExecutors';
import { nodesByKey } from './playbookGraph';
import { enqueueExecution } from './playbookQueues';
import type { PlaybookNodeView } from './playbookState';
import { kickPlaybookWorker } from './playbookWorker';
import {
  createdByColumns,
  type RequestPrincipal,
  servedPrincipal,
} from './principals';
import { assertProjectAcceptsWork } from './projectPause';
import { storedAuthority } from './workAuthority';

const log = createDebug('naturali-engine:playbookExecutions');

type ExecutionRow = InstanceType<(typeof db)['PlaybookExecution']>;

export const mapPlaybookExecution = (args: {
  row: ExecutionRow;
  casePublicId: string;
}) => {
  const { row } = args;
  return {
    id: row.publicId,
    case_id: args.casePublicId,
    node_id: row.node,
    playbook_version: row.playbookVersion,
    executor: row.executorType
      ? { type: row.executorType, id: row.executorId }
      : null,
    status: row.status,
    result: row.result,
    run_id: row.runId,
    input: row.input,
    output: row.output ?? null,
    output_revision: row.outputRevision,
    error: row.error,
    ...servedPrincipal({
      row,
      prefix: 'createdBy',
      wire: 'created_by_',
    }),
    on_behalf_of: row.onBehalfOf ?? null,
    created_at: row.createdAt,
    finished_at: row.finishedAt,
  };
};

// `done` runs on request only: the cascade never reruns a current output, and
// an equal output writes no revision, so nothing downstream reruns either.
const RUNNABLE_STATES: ReadonlySet<string> = new Set([
  'ready',
  'stale',
  'failed',
  'done',
]);

/** A node runs when its inputs are set and nothing of it is in flight. */
const assertRunnable = (args: {
  node: PlaybookNode;
  view: PlaybookNodeView;
}): void => {
  const { node, view } = args;
  const blocked = view.missing.length > 0 || view.blockedBy.length > 0;
  if (node.kind !== 'decision' && !blocked && RUNNABLE_STATES.has(view.state)) {
    return;
  }
  throw new DomainError(
    'PLAYBOOK_NODE_NOT_RUNNABLE',
    node.kind === 'decision'
      ? `Node '${node.id}' is settled by answering its decision, not a run.`
      : `Node '${node.id}' is ${view.state} and cannot run now.`,
    {
      node_id: node.id,
      state: view.state,
      missing: view.missing,
      blocked_by: view.blockedBy,
    }
  );
};

/** The node of the case's version a route names. */
export const readCaseNode = (args: {
  definition: Parameters<typeof nodesByKey>[0]['definition'];
  node: unknown;
}): PlaybookNode => {
  const found =
    typeof args.node === 'string'
      ? nodesByKey({ definition: args.definition }).get(args.node)
      : undefined;
  if (!found) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `node must name a node of the case's playbook version.`,
      { node_id: args.node }
    );
  }
  return found;
};

export const getPlaybookCaseExecution = async (args: {
  projectIds?: number[];
  caseId: string;
  id: string;
}) => {
  log('getPlaybookCaseExecution: id=%s', args.id);
  const row = await playbookCases.getByPublicId({
    projectIds: args.projectIds,
    id: args.caseId,
  });
  const execution = await db.PlaybookExecution.findOne({
    where: { publicId: args.id, caseId: row.id as number },
  });
  if (!execution) {
    throw notFound({ noun: 'Playbook execution', id: args.id });
  }
  return mapPlaybookExecution({
    row: execution as ExecutionRow,
    casePublicId: row.publicId,
  });
};

/**
 * Settled, parked on a task or run it started, or held `queued` by a pause:
 * nothing more happens until something outside it does.
 */
const executionAtRest = async (executionId: number): Promise<boolean> => {
  const execution = await db.PlaybookExecution.findByPk(executionId, {
    include: [
      {
        model: db.PlaybookCase,
        as: 'case',
        attributes: ['pauseRequestedAt'],
        include: [
          { model: db.Project, as: 'project', attributes: ['pausedAt'] },
        ],
      },
    ],
  });
  if (!execution) return true;
  if (execution.status === 'running') return isParkedExecution(execution);
  if (execution.status !== 'queued') return true;
  return Boolean(
    execution.case.pauseRequestedAt || execution.case.project.pausedAt
  );
};

/** Kicks the worker; with `wait`, answers once the execution is at rest. */
const answerRun = async (args: {
  projectIds?: number[];
  caseId: string;
  wait: boolean;
  execution: ExecutionRow;
}) => {
  const { execution } = args;
  const answer = () => {
    return getPlaybookCaseExecution({
      projectIds: args.projectIds,
      caseId: args.caseId,
      id: execution.publicId,
    });
  };
  if (!args.wait) {
    // Read before the worker starts, so the answer is the one recorded.
    const queued = await answer();
    kickPlaybookWorker();
    return queued;
  }
  kickPlaybookWorker();
  await waitUntil({
    label: execution.publicId,
    done: () => {
      return executionAtRest(execution.id as number);
    },
  });
  return answer();
};

/**
 * Runs one node of a case now. The node and its state are checked before
 * the execution is queued; the executor's start, where it starts. Without `wait`
 * it answers `queued` and a worker runs it; with it, it answers once the
 * executor settles or parks on a task or a run that settles it later.
 */
export const runPlaybookNode = async (args: {
  projectIds?: number[];
  caseId: string;
  node: unknown;
  wait: boolean;
  createdBy: RequestPrincipal | null;
  onBehalfOf: OnBehalfOf | null;
}) => {
  log('runPlaybookNode: case=%s node=%s', args.caseId, args.node);
  const row = await playbookCases.getByPublicId({
    projectIds: args.projectIds,
    id: args.caseId,
  });
  const definition = await caseDefinition({ row });
  const node = readCaseNode({ definition, node: args.node });
  await assertProjectAcceptsWork({ projectId: row.projectId });
  const authority = await caseAuthority({ row });

  const execution = await withLockedCase({
    row,
    work: async ({ locked, transaction }) => {
      assertCaseAcceptsWork({ locked, publicId: row.publicId });
      const view = (
        await caseNodeStates({
          caseDbId: row.id as number,
          definition,
          transaction,
        })
      ).views.get(node.id)!;
      assertRunnable({ node, view });
      const created = await db.PlaybookExecution.create(
        {
          caseId: row.id as number,
          node: node.id,
          playbookVersion: row.playbookVersion,
          executorType: node.executor?.type ?? null,
          executorId: node.executor?.id ?? null,
          status: 'queued',
          basis: view.basis,
          input: executorInput({
            executor: node.executor,
            values: view.values,
          }),
          ...createdByColumns(args.createdBy),
          onBehalfOf: args.onBehalfOf,
          authority: await storedAuthority({
            authority,
            projectId: row.projectId,
          }),
        },
        { transaction }
      );
      await enqueueExecution({
        executionId: created.id as number,
        caseDbId: row.id as number,
        transaction,
      });
      return created;
    },
  });

  return answerRun({ ...args, execution });
};

export const listPlaybookCaseExecutions = async (args: {
  projectIds?: number[];
  caseId: string;
  node?: string;
  limit?: number;
  cursor?: string;
}) => {
  log('listPlaybookCaseExecutions: case=%s', args.caseId);
  const row = await playbookCases.getByPublicId({
    projectIds: args.projectIds,
    id: args.caseId,
  });
  const where: Record<string, unknown> = { caseId: row.id as number };
  if (args.node !== undefined) where.node = args.node;

  return paginatedList({
    limit: args.limit,
    cursor: args.cursor,
    filters: {
      projectIds: args.projectIds,
      caseId: args.caseId,
      node: args.node,
    },
    where,
    order: [['createdAt', 'DESC']],
    model: db.PlaybookExecution,
    query: ({ where: pageWhere, limit, order }) => {
      return db.PlaybookExecution.findAll({ where: pageWhere, order, limit });
    },
    map: (execution) => {
      return mapPlaybookExecution({
        row: execution as ExecutionRow,
        casePublicId: row.publicId,
      });
    },
  });
};

/** The executor each completion event can settle. */
const EXECUTOR_OF_EVENT: Record<string, string> = {
  'tasks.closed': 'workflow',
  'orchestration_runs.completed': 'orchestration',
  'orchestration_runs.failed': 'orchestration',
};

const settleRunExecutions = async (
  event: NaturaliEngineEvent
): Promise<void> => {
  const pending = await db.PlaybookExecution.findAll({
    where: {
      executorType: EXECUTOR_OF_EVENT[event.type],
      runId: event.resourceId,
      status: 'running',
    },
  });
  for (const execution of pending) {
    await settleFromRun({ execution });
  }
};

/** Settles a node whose task closed or whose orchestration run ended. */
export const initializePlaybookExecutionListener = (): void => {
  onEvent({
    types: [
      'tasks.closed',
      'orchestration_runs.completed',
      'orchestration_runs.failed',
    ],
    handler: (event) => {
      retryOrRecordDrop({
        stage: 'playbook_execution_settle',
        label: 'settleRunExecutions',
        event,
        operation: () => {
          return settleRunExecutions(event);
        },
      });
    },
  });
};
