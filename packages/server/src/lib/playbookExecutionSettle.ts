import createDebug from 'debug';

import { db } from '../db';
import type { DomainError } from '../errors';
import type { Transaction } from './dbTransaction';
import { mapRunWithIncludes } from './orchestrationRunHelpers';
import { advancePlaybookCase } from './playbookCascade';
import {
  appendEntries,
  caseDefinition,
  caseNodeStates,
  lockCase,
  playbookCases,
} from './playbookCases';
import type { JsonValue } from './playbookDefinition';
import {
  type ExecutorOutcome,
  orchestrationOutcome,
} from './playbookExecutors';
import { type PlaybookBasis, samePlaybookBasis } from './playbookState';
import { stableDigest } from './stableDigest';
import { isStepRefusal } from './stepRefusal';
import {
  INTERNAL_FAILURE,
  type StoredError,
  toStoredError,
} from './storedError';
import { getTask } from './tasks';

const log = createDebug('naturali-engine:playbookExecutions');

type ExecutionRow = InstanceType<(typeof db)['PlaybookExecution']>;

/** How an execution ended: the executor's output, or why it has none. */
export type ExecutionSettlement =
  { output: JsonValue; runId: string | null } | { error: StoredError };

type CaseRow = InstanceType<(typeof db)['PlaybookCase']>;

/** The execution and its case, locked; null once it has settled. */
const lockRunning = async (args: {
  executionId: number;
  transaction: Transaction;
}): Promise<{ locked: CaseRow; execution: ExecutionRow } | null> => {
  const { transaction } = args;
  const unlocked = await db.PlaybookExecution.findByPk(args.executionId, {
    transaction,
  });
  // Deleting the case deletes its executions, so there is nothing to settle.
  if (!unlocked) return null;
  // Lock order matches every other case write: the case, then its rows.
  const locked = await lockCase({ caseDbId: unlocked.caseId, transaction });
  const execution = await db.PlaybookExecution.findByPk(args.executionId, {
    lock: transaction.LOCK.UPDATE,
    transaction,
  });
  return execution!.status === 'running'
    ? { locked: locked!, execution: execution! }
    : null;
};

/**
 * Whether the node still reads what the execution read, and the output it
 * holds now.
 */
const readNode = async (args: {
  locked: CaseRow;
  execution: ExecutionRow;
  transaction: Transaction;
}) => {
  const { execution } = args;
  const row = await playbookCases.reload(args.locked);
  const { snapshot, views } = await caseNodeStates({
    caseDbId: row.id as number,
    definition: await caseDefinition({ row }),
    transaction: args.transaction,
  });
  const view = views.get(execution.node)!;
  const current = samePlaybookBasis({
    left: execution.basis as PlaybookBasis,
    right: view.basis,
  });
  return {
    result: current ? 'current' : 'superseded',
    output: snapshot[execution.node]?.output,
  };
};

/** Appends the output entry; answers its revision. */
const writeOutput = async (args: {
  locked: CaseRow;
  execution: ExecutionRow;
  output: JsonValue;
  transaction: Transaction;
}): Promise<number> => {
  const { execution } = args;
  const [revision] = await appendEntries({
    locked: args.locked,
    transaction: args.transaction,
    generationId: null,
    entries: [
      {
        node: execution.node,
        kind: 'output',
        field: null,
        value: args.output,
        basis: execution.basis as PlaybookBasis,
        playbookVersion: execution.playbookVersion,
        createdBy: null,
        onBehalfOf: null,
      },
    ],
  });
  return revision;
};

/** The settle itself; answers the case it settled in, null when it did not. */
const settleOnce = async (args: {
  executionId: number;
  settlement: ExecutionSettlement;
}): Promise<number | null> => {
  const { settlement } = args;

  return db.sequelize.transaction(async (transaction) => {
    const running = await lockRunning({
      executionId: args.executionId,
      transaction,
    });
    if (!running) return null;
    const { locked, execution } = running;
    const { result, output } = await readNode({
      locked,
      execution,
      transaction,
    });
    const finishedAt = new Date();

    if ('error' in settlement) {
      log('settleExecution: %s failed', execution.publicId);
      await execution.update(
        { status: 'failed', result, error: settlement.error, finishedAt },
        { transaction }
      );
      return locked.id as number;
    }

    const changed =
      !output || stableDigest(output.value) !== stableDigest(settlement.output);
    const revision =
      result === 'current' && changed
        ? await writeOutput({
            locked,
            execution,
            output: settlement.output,
            transaction,
          })
        : null;

    log(
      'settleExecution: %s %s revision=%s',
      execution.publicId,
      result,
      revision
    );
    await execution.update(
      {
        status: 'completed',
        result,
        output: settlement.output,
        outputRevision: revision,
        runId: settlement.runId ?? execution.runId,
        error: null,
        finishedAt,
      },
      { transaction }
    );
    return locked.id as number;
  });
};

/**
 * Settles a running execution once, under the case's lock, then advances the
 * case. An execution whose inputs moved while it ran is kept as `superseded`
 * and writes nothing; one that returned the node's current value writes no
 * revision, which leaves every node reading it current.
 */
export const settleExecution = async (args: {
  executionId: number;
  settlement: ExecutionSettlement;
}): Promise<void> => {
  const caseDbId = await settleOnce(args);
  if (caseDbId !== null) await advancePlaybookCase({ caseDbId });
};

type PendingOutcome = Extract<ExecutorOutcome, { kind: 'pending' }>;

/**
 * Where an execution stands once its work returns: settled, parked on a task
 * or run it started, or back to `queued` behind its case's pause.
 */
export type ExecutionProgress = 'settled' | 'parked' | 'requeued';

/**
 * The executor's start was refused, by admission or by its payer: the execution
 * goes back to `queued`, the refusal as its `error`, and its case pauses, so
 * resuming the case runs it.
 */
const parkRefusedExecution = async (args: {
  execution: ExecutionRow;
  error: DomainError;
}): Promise<void> => {
  const { execution } = args;
  log('parkRefusedExecution: %s refused', execution.publicId);
  await db.sequelize.transaction(async (transaction) => {
    await db.PlaybookExecution.update(
      {
        status: 'queued',
        error: toStoredError({
          error: args.error,
          opaque: INTERNAL_FAILURE,
          label: 'playbook execution',
        }),
      },
      {
        where: { id: execution.id as number, status: 'running' },
        transaction,
      }
    );
    await db.PlaybookCase.update(
      { pauseRequestedAt: new Date() },
      {
        where: { id: execution.caseId, pauseRequestedAt: null },
        transaction,
      }
    );
  });
};

/** Settles from an outcome or the error it threw; answers it if pending. */
const settleUnlessPending = async (args: {
  execution: ExecutionRow;
  outcome: () => Promise<ExecutorOutcome>;
}): Promise<PendingOutcome | ExecutionProgress> => {
  const executionId = args.execution.id as number;
  let outcome: ExecutorOutcome;
  try {
    outcome = await args.outcome();
  } catch (error) {
    if (isStepRefusal(error)) {
      await parkRefusedExecution({ execution: args.execution, error });
      return 'requeued';
    }
    await settleExecution({
      executionId,
      settlement: {
        error: toStoredError({
          error,
          opaque: INTERNAL_FAILURE,
          label: 'playbook execution',
        }),
      },
    });
    return 'settled';
  }
  if (outcome.kind === 'pending') return outcome;
  await settleExecution({
    executionId,
    settlement: { output: outcome.output, runId: outcome.runId },
  });
  return 'settled';
};

/** Where a pending execution's task or run has got to. */
const readRunOutcome = async (args: {
  executorType: string | null;
  runId: string;
}): Promise<ExecutorOutcome> => {
  const { runId } = args;
  if (args.executorType === 'workflow') {
    const task = await getTask({ id: runId });
    if (task.status !== 'closed') return { kind: 'pending', runId };
    return { kind: 'settled', output: task.payload as JsonValue, runId };
  }
  const run = await db.OrchestrationRun.findOne({
    where: { publicId: runId },
    attributes: ['id'],
  });
  return orchestrationOutcome(await mapRunWithIncludes(run!.id as number));
};

/** Settles a pending execution if its task or run has ended. */
export const settleFromRun = async (args: {
  execution: ExecutionRow;
}): Promise<ExecutionProgress> => {
  const { execution } = args;
  const progress = await settleUnlessPending({
    execution,
    outcome: () => {
      return readRunOutcome({
        executorType: execution.executorType,
        runId: execution.runId as string,
      });
    },
  });
  return typeof progress === 'string' ? progress : 'parked';
};

/** Settles an execution from what its executor came to. */
export const settleFromOutcome = async (args: {
  execution: ExecutionRow;
  outcome: () => Promise<ExecutorOutcome>;
}): Promise<ExecutionProgress> => {
  const pending = await settleUnlessPending(args);
  if (typeof pending === 'string') return pending;

  // The run id is stored before the run is read back, so a completion event
  // arriving in between finds the execution, and one that arrived before it
  // is caught by the read.
  await args.execution.update({ runId: pending.runId });
  return settleFromRun({ execution: args.execution });
};
