import createDebug from 'debug';

import { db } from '../db';
import { workCaller } from '../middleware/auth';
import { advancePlaybookCase } from './playbookCascade';
import { isParkedExecution } from './playbookCaseAutomation';
import {
  caseDefinition,
  caseNodeStates,
  type PlaybookCaseRow,
  playbookCases,
} from './playbookCases';
import {
  type ExecutionProgress,
  settleExecution,
  settleFromOutcome,
  settleFromRun,
} from './playbookExecutionSettle';
import { type ExecutorRunAs, startExecutor } from './playbookExecutors';
import { nodesByKey } from './playbookGraph';
import { PARKED_RECHECK_MS } from './playbookQueues';
import { samePlaybookBasis } from './playbookState';
import { resourceWorkAuthority } from './resourceWork';
import type { StoredError } from './storedError';
import {
  forWork,
  parseWorkAuthority,
  requireWorkAuthority,
  type WorkAuthority,
} from './workAuthority';

const log = createDebug('naturali-engine:playbookExecutions');

/**
 * The authority a case's executions run under: its pinned version's grant,
 * so they act as the version whoever wrote it.
 */
export const caseAuthority = async (args: {
  row: PlaybookCaseRow;
}): Promise<WorkAuthority> => {
  const { row } = args;
  const version = await db.PlaybookVersion.findOne({
    where: { playbookId: row.playbookId, version: row.playbookVersion },
    attributes: ['publicId'],
    rejectOnEmpty: true,
  });
  // Each node's starts are checked at their entry points as it runs.
  return resourceWorkAuthority({
    carrier: 'playbookVersions',
    id: version.publicId as string,
    projectId: row.projectId,
    startedBy: null,
    starts: [],
  });
};

/**
 * Work's authority (the case's when none is given), resolved as a request
 * would be, serving the case's actor or none. Work holding none, or whose
 * authority no longer resolves, is refused.
 */
export const resolveRunAs = async (args: {
  row: PlaybookCaseRow;
  authority?: WorkAuthority | null;
  workPublicId?: string;
}): Promise<ExecutorRunAs> => {
  const { row } = args;
  const work = args.workPublicId ?? row.publicId;
  const authority = requireWorkAuthority({
    authority:
      args.authority === undefined
        ? await caseAuthority({ row })
        : args.authority,
    work,
  });
  await workCaller({ db, authority, work });
  return {
    authority: {
      ...forWork({ authority, work }),
      actor: row.actor?.publicId ?? null,
    },
  };
};

type ExecutionRow = InstanceType<(typeof db)['PlaybookExecution']>;

const INTERRUPTED = {
  code: 'PLAYBOOK_EXECUTION_INTERRUPTED',
  message:
    'The worker running this execution stopped after its executor started.',
};

/** When the queue next reads an execution, or null once nothing is left. */
export type ExecutionWait = Date | null;

const parkedUntil = (progress: ExecutionProgress): ExecutionWait => {
  if (progress === 'parked') return new Date(Date.now() + PARKED_RECHECK_MS);
  return progress === 'requeued' ? new Date() : null;
};

/** Settles `superseded` an execution that has not started. */
const supersedeQueued = async (execution: ExecutionRow): Promise<void> => {
  log('runQueuedExecution: %s superseded before it ran', execution.publicId);
  const [superseded] = await db.PlaybookExecution.update(
    {
      status: 'completed',
      result: 'superseded',
      output: null,
      outputRevision: null,
      runId: null,
      error: null,
      finishedAt: new Date(),
    },
    { where: { id: execution.id as number, status: 'queued' } }
  );
  if (superseded > 0) await advancePlaybookCase({ caseDbId: execution.caseId });
};

/** Marks the execution started; false when another writer moved it first. */
const markStarted = async (execution: ExecutionRow): Promise<boolean> => {
  const [started] = await db.PlaybookExecution.update(
    { status: 'running' },
    { where: { id: execution.id as number, status: 'queued' } }
  );
  return started === 1;
};

/**
 * Starts a queued execution. Its node is read again first: one whose inputs
 * moved since it was queued settles `superseded` without running, and
 * otherwise the values it runs on are the ones it was queued with. It is
 * marked `running` only as its executor starts, so until then an interrupted
 * one runs again.
 */
const startQueued = async (execution: ExecutionRow): Promise<ExecutionWait> => {
  const row = await playbookCases.reload(
    (await db.PlaybookCase.findByPk(execution.caseId))!
  );
  const definition = await caseDefinition({ row });
  const node = nodesByKey({ definition }).get(execution.node)!;
  const { views } = await caseNodeStates({
    caseDbId: row.id as number,
    definition,
  });
  const view = views.get(node.id)!;

  if (
    !samePlaybookBasis({
      left: view.basis,
      right: execution.basis as typeof view.basis,
    })
  ) {
    await supersedeQueued(execution);
    return null;
  }
  if (!(await markStarted(execution))) return null;

  const { executor } = node;
  const progress = await settleFromOutcome({
    execution,
    outcome: async () => {
      if (node.upstream) {
        // The basis matched, so the pulled node is still `done` on it.
        return { kind: 'settled', output: view.pulled ?? null, runId: null };
      }
      if (!executor) {
        return { kind: 'settled', output: view.values, runId: null };
      }
      return startExecutor({
        executor,
        values: view.values,
        input: execution.input as Record<string, unknown>,
        knowledge: { playbook: definition.knowledge, node: node.knowledge },
        projectId: row.projectId,
        projectPublicId: row.project.publicId,
        executionPublicId: execution.publicId,
        title: `${row.subject} · ${node.title}`,
        runAs: await resolveRunAs({
          row,
          authority: parseWorkAuthority(execution.authority),
          workPublicId: execution.publicId,
        }),
      });
    },
  });
  return parkedUntil(progress);
};

/**
 * An execution found started: one parked on a task or run reads it, which
 * settles it when the event that would have was never delivered; any other
 * was running in a worker that stopped, and fails as interrupted rather than
 * acting twice.
 */
const resumeStarted = async (
  execution: ExecutionRow
): Promise<ExecutionWait> => {
  if (isParkedExecution(execution)) {
    return parkedUntil(await settleFromRun({ execution }));
  }
  // A previous release claims an execution under a lease: one it holds is its own.
  const lease = execution.leaseExpiresAt;
  if (lease && lease.getTime() > Date.now()) return lease;
  log('runQueuedExecution: %s interrupted', execution.publicId);
  await settleExecution({
    executionId: execution.id as number,
    settlement: { error: INTERRUPTED },
  });
  return null;
};

/** Drives the execution a queue item names as far as it goes now. */
export const runQueuedExecution = async (args: {
  executionId: number;
}): Promise<ExecutionWait> => {
  const execution = await db.PlaybookExecution.findByPk(args.executionId);
  // Deleting the case deletes its executions.
  if (!execution) return null;
  if (execution.status === 'queued') return startQueued(execution);
  if (execution.status === 'running') return resumeStarted(execution);
  return null;
};

/** Fails an execution whose item ran out of attempts, started or not. */
export const failQueuedExecution = async (args: {
  executionId: number;
  error: StoredError;
}): Promise<void> => {
  await db.PlaybookExecution.update(
    { status: 'running' },
    { where: { id: args.executionId, status: 'queued' } }
  );
  await settleExecution({
    executionId: args.executionId,
    settlement: { error: args.error },
  });
};
