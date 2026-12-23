import createDebug from 'debug';

import { db } from '../db';
import type { Transaction } from './dbTransaction';
import {
  announceDecisions,
  reconcileDecisionNodes,
} from './playbookCaseDecisions';
import {
  caseDefinition,
  caseNodeStates,
  lockCase,
  playbookCases,
} from './playbookCases';
import { dependentCases } from './playbookCaseUpstreams';
import { caseAuthority } from './playbookExecutionWork';
import { executorInput } from './playbookExecutors';
import { enqueueExecution } from './playbookQueues';
import { kickPlaybookWorker } from './playbookWorker';
import { storedAuthority } from './workAuthority';

const log = createDebug('naturali-engine:playbookCascade');

/**
 * Under the case's lock: the decisions its nodes wait on, and what runs now.
 * A paused case starts nothing, but its decisions still follow its inputs.
 */
const queueRunnable = async (args: {
  caseDbId: number;
  transaction: Transaction;
}): Promise<{ queued: number; decisions: number[] } | null> => {
  const { transaction } = args;
  const locked = await lockCase({ caseDbId: args.caseDbId, transaction });
  if (!locked) return null;

  const row = await playbookCases.reload(locked);
  const definition = await caseDefinition({ row });
  const { views } = await caseNodeStates({
    caseDbId: args.caseDbId,
    definition,
    transaction,
  });
  const decisions = await reconcileDecisionNodes({
    row,
    definition,
    views,
    transaction,
  });
  if (locked.pauseRequestedAt) return { queued: 0, decisions };

  const authority = await storedAuthority({
    authority: await caseAuthority({ row }),
    projectId: row.projectId,
  });
  let count = 0;
  for (const node of definition.nodes) {
    const view = views.get(node.id)!;
    if (!view.runnable) continue;
    const execution = await db.PlaybookExecution.create(
      {
        caseId: args.caseDbId,
        node: node.id,
        playbookVersion: row.playbookVersion,
        executorType: node.executor?.type ?? null,
        executorId: node.executor?.id ?? null,
        status: 'queued',
        authority,
        basis: view.basis,
        input: executorInput({
          executor: node.executor,
          values: view.values,
        }),
      },
      { transaction }
    );
    await enqueueExecution({
      executionId: execution.id as number,
      caseDbId: args.caseDbId,
      transaction,
    });
    count += 1;
  }
  return { queued: count, decisions };
};

/**
 * Queues an execution for every node of the case that can run now, and
 * brings the decisions of its decision nodes in line with their inputs, under
 * the case's lock, so two writers never queue one node or open one decision
 * twice. A paused case queues nothing. Called after every write that can change
 * a node's state: a case created, inputs written, an execution settled or a
 * decision answered, a pause lifted.
 */
export const advancePlaybookCase = async (args: {
  caseDbId: number;
}): Promise<void> => {
  const { queued, decisions } = await db.sequelize.transaction(
    async (transaction) => {
      const advanced = await queueRunnable({ ...args, transaction });
      return advanced ?? { queued: 0, decisions: [] };
    }
  );
  await announceDecisions({ decisionDbIds: decisions });

  log('advancePlaybookCase: case=%d queued=%d', args.caseDbId, queued);
  if (queued > 0) kickPlaybookWorker();

  // A dependent's first pull waits on this case's node reaching `done`, so
  // every write here wakes the cases bound to it. A pulled node it already
  // holds is never runnable, so this queues only first pulls.
  for (const dependent of await dependentCases(args)) {
    await advancePlaybookCase({ caseDbId: dependent.id });
  }
};
