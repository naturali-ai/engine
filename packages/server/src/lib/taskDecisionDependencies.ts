import { PUBLIC_ID_PREFIXES } from '@naturali/engine-postgresdb';
import createDebug from 'debug';
import { db } from 'src/db';

import { DomainError } from '../errors';
import type { Transaction } from './dbTransaction';
import {
  OPEN_DECISION_STATUSES,
  registerDecisionClosedHandler,
} from './decisionRecord';
import { emitEvents, onCommitted } from './eventBus';
import {
  dependencyMomentEvents,
  fireDependencyMoment,
} from './taskDependencyMoments';
import { freedBySettle } from './taskReadiness';

const log = createDebug('naturali-engine:tasks');

type DecisionRow = InstanceType<(typeof db)['Decision']>;

/** What a dependency waits on: a task or a decision, by public id. */
export type DependencyTarget = { taskId: string } | { decisionId: string };

/**
 * The end a request names: exactly one of `depends_on_task_id` and
 * `depends_on_decision_id`.
 */
export const dependencyTargetOf = (args: {
  dependsOnTaskId?: unknown;
  dependsOnDecisionId?: unknown;
}): DependencyTarget => {
  const { dependsOnTaskId, dependsOnDecisionId } = args;
  if (
    typeof dependsOnTaskId === 'string' &&
    dependsOnDecisionId === undefined
  ) {
    return { taskId: dependsOnTaskId };
  }
  if (
    typeof dependsOnDecisionId === 'string' &&
    dependsOnTaskId === undefined
  ) {
    return { decisionId: dependsOnDecisionId };
  }
  throw new DomainError(
    'VALIDATION_FAILED',
    'A dependency has exactly one of depends_on_task_id and depends_on_decision_id; the body has neither or both.'
  );
};

/** A path's dependency end: a decision id by its prefix, else a task id. */
export const dependencyTargetOfId = (id: string): DependencyTarget => {
  return id.startsWith(PUBLIC_ID_PREFIXES.decision)
    ? { decisionId: id }
    : { taskId: id };
};

export const isOpenDecision = (decision: DecisionRow): boolean => {
  return (OPEN_DECISION_STATUSES as readonly string[]).includes(
    decision.status
  );
};

/**
 * The decision a new edge waits on, in the task's project, locked against a
 * settling write until the edge commits, so the settlement sees the edge.
 */
export const lockDecisionEnd = async (args: {
  decisionId: string;
  projectId: number;
  transaction: Transaction;
}): Promise<DecisionRow> => {
  const decision = await db.Decision.findOne({
    where: { publicId: args.decisionId, projectId: args.projectId },
    lock: args.transaction.LOCK.SHARE,
    transaction: args.transaction,
  });
  if (!decision) {
    throw new DomainError(
      'TASK_DEPENDENCY_TARGET_NOT_FOUND',
      `Decision '${args.decisionId}' not found in the project of the task.`,
      { depends_on_decision_id: args.decisionId }
    );
  }
  return decision;
};

export const refuseSettledDecision = (decision: DecisionRow): void => {
  if (isOpenDecision(decision)) return;
  throw new DomainError(
    'TASK_DEPENDENCY_DECISION_SETTLED',
    `Decision '${decision.publicId}' is ${decision.status}; it holds nothing.`,
    { depends_on_decision_id: decision.publicId, status: decision.status }
  );
};

// Every settlement, whoever writes it, frees the tasks waiting on it.
registerDecisionClosedHandler(async ({ row, transaction }) => {
  const freed = await freedBySettle({
    decisionId: row.id as number,
    transaction,
  });
  log('decision settled: id=%s freed=%d', row.publicId, freed.length);
  const moment = {
    moment: 'unblocked',
    taskIds: freed,
    projectId: row.projectId,
    cause: { decision_id: row.publicId, status: row.status },
  } as const;
  await emitEvents({
    events: await dependencyMomentEvents({ ...moment, transaction }),
    transaction,
  });
  onCommitted({
    transaction,
    run: () => {
      return fireDependencyMoment({ ...moment, chainDepth: 0 });
    },
  });
});
