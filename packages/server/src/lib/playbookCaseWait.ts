import createDebug from 'debug';

import { db } from '../db';
import { caseHasOwnWork } from './playbookCaseAutomation';
import {
  type CanAnswerDecision,
  decisionsOpened,
} from './playbookCaseDecisions';
import type { SelectPlaybookCaseNodes } from './playbookCaseNodes';
import { playbookCaseNext } from './playbookCaseReads';
import {
  caseDefinition,
  caseNodeStates,
  type MappedPlaybookCase,
  mapPlaybookCase,
  type PlaybookCaseRow,
  playbookCases,
} from './playbookCases';

const log = createDebug('naturali-engine:playbookCases');

const POLL_MIN_MS = 50;
const POLL_MAX_MS = 1000;
/** How long a `wait` holds its answer; past it the answer is what stands. */
const WAIT_LIMIT_MS = 15 * 60 * 1000;

/**
 * Reads until `done` holds, or the wait limit passes. The work runs in a
 * worker, this process's or another's, so only its records are watched.
 */
export const waitUntil = async (args: {
  done: () => Promise<boolean>;
  label: string;
}): Promise<void> => {
  const deadline = Date.now() + WAIT_LIMIT_MS;
  let delay = POLL_MIN_MS;
  while (!(await args.done())) {
    if (Date.now() >= deadline) {
      log('waitUntil: %s still running', args.label);
      return;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, delay);
    });
    delay = Math.min(delay * 2, POLL_MAX_MS);
  }
};

/**
 * At rest when the case is paused, or when nothing of its own is in flight and
 * nothing is left to queue or to open a decision for. All are read in one
 * snapshot: a settle commits before the cascade queues the next wave and opens
 * its decisions, so two reads could see a node neither runnable nor queued.
 */
const atRest = async (row: PlaybookCaseRow): Promise<boolean> => {
  if (row.pauseRequestedAt || row.project.pausedAt) return true;
  const definition = await caseDefinition({ row });
  return db.sequelize.transaction(async (transaction) => {
    await db.sequelize.query(
      'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY',
      { transaction }
    );
    if (await caseHasOwnWork({ caseDbId: row.id as number, transaction })) {
      return false;
    }
    const { views } = await caseNodeStates({
      caseDbId: row.id as number,
      definition,
      transaction,
    });
    const runnable = [...views.values()].some((view) => {
      return view.runnable;
    });
    return (
      !runnable && decisionsOpened({ row, definition, views, transaction })
    );
  });
};

export type AnsweredPlaybookCase = MappedPlaybookCase & {
  next?: Awaited<ReturnType<typeof playbookCaseNext>>;
};

/**
 * The case as a write leaves it. With `wait`, once every execution the write
 * queued, and every one those queue in turn, has settled or parked on a task
 * or run and the decisions they lead to are open, or the case is paused;
 * bounded by the wait limit. With `changes`, only the nodes `select` picks,
 * and `next`.
 */
export const answerPlaybookCase = async (args: {
  row: PlaybookCaseRow;
  wait: boolean;
  canAnswerDecision: CanAnswerDecision;
  changes: { select: SelectPlaybookCaseNodes; opening: boolean } | null;
}): Promise<AnsweredPlaybookCase> => {
  const { row, changes, canAnswerDecision } = args;
  if (args.wait) {
    await waitUntil({
      label: row.publicId,
      done: async () => {
        return atRest(await playbookCases.reload(row));
      },
    });
  }
  const answered = await mapPlaybookCase({
    row: await playbookCases.reload(row),
    canAnswerDecision,
    select: changes?.select,
  });
  if (!changes) return answered;
  return {
    ...answered,
    next: await playbookCaseNext({
      caseDbId: row.id as number,
      opening: changes.opening,
      canAnswerDecision,
    }),
  };
};
