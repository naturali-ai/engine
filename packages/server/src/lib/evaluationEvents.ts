/**
 * Eval run lifecycle webhooks (the evaluations module doc).
 *
 * This event plus the verdict it carries **is** the promotion gate consumed by
 * the agents module's eval-gated promotion: a deploy pipeline subscribes, reads
 * `verdict`, and promotes or aborts. That is why the payload is the run record,
 * verdict and aggregates included, rather than only an id to fetch — a gate
 * that has to make a second call to learn its answer is a gate that can fail
 * open when the second call does.
 */
import createDebug from 'debug';

import type { Transaction } from './dbTransaction';
import { mapEvalRun, reloadEvalRun } from './evaluationRunReads';
import { emitLoadedRecordEvent } from './recordEvents';

const log = createDebug('naturali-engine:evaluations');

/** A run reached a terminal status with its items scored. */
export const EVAL_RUN_COMPLETED_EVENT = 'eval_runs.completed';

/** A run could not be executed to completion (infrastructure failure). */
export const EVAL_RUN_FAILED_EVENT = 'eval_runs.failed';

/**
 * Fires one eval run lifecycle event, carrying the run as `GET` answers it.
 *
 * Stored in the transaction that settles the run: a gate hears of every run
 * that settled. Called from the single finalize path, which both the
 * synchronous and the queued run funnel through, so a run cannot fire twice.
 */
export const emitEvalRunEvent = async (args: {
  event: typeof EVAL_RUN_COMPLETED_EVENT | typeof EVAL_RUN_FAILED_EVENT;
  projectId: number;
  run: { id?: unknown; publicId: string };
  transaction: Transaction;
}): Promise<void> => {
  log('emitEvalRunEvent: event=%s run=%s', args.event, args.run.publicId);

  await emitLoadedRecordEvent({
    transaction: args.transaction,
    type: args.event,
    projectId: args.projectId,
    resourceType: 'eval_run',
    resourceId: args.run.publicId,
    load: async ({ transaction }) => {
      return mapEvalRun(await reloadEvalRun(args.run, { transaction }));
    },
    place: (run) => {
      return { parentId: run.eval_id };
    },
  });
};
