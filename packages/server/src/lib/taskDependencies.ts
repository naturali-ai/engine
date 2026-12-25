import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';
import { db } from 'src/db';

import { DomainError, notFound } from '../errors';
import { lockForTransaction } from './advisoryLocks';
import type { Transaction } from './dbTransaction';
import { emitEvents } from './eventBus';
import { paginatedList } from './pagination';
import { createdByColumns, servedPrincipal } from './principals';
import {
  type DependencyTarget,
  isOpenDecision,
  lockDecisionEnd,
  refuseSettledDecision,
} from './taskDecisionDependencies';
import {
  dependencyMomentEvents,
  fireDependencyMoment,
} from './taskDependencyMoments';
import { freedAmong, unheldAmong } from './taskReadiness';
import {
  findTaskInstance,
  recordedTaskPrincipal,
  type TaskInstance,
  type TaskPrincipal,
} from './tasks';

const log = createDebug('naturali-engine:tasks');

type TaskRow = InstanceType<(typeof db)['Task']>;
type DecisionRow = InstanceType<(typeof db)['Decision']>;
type DependencyRow = InstanceType<(typeof db)['TaskDependency']> & {
  task?: TaskRow;
  dependsOnTask?: TaskRow | null;
  dependsOnDecision?: DecisionRow | null;
};

const taskRef = (task: TaskRow) => {
  return {
    id: task.publicId,
    title: task.title,
    state: task.state,
    status: task.status,
  };
};

/** The end that is not set is absent, never null. */
const otherEndOf = (row: DependencyRow) => {
  if (row.dependsOnDecision) {
    return {
      depends_on_decision: {
        id: row.dependsOnDecision.publicId,
        status: row.dependsOnDecision.status,
      },
    };
  }
  return { depends_on_task: taskRef(row.dependsOnTask!) };
};

const mapDependency = (row: DependencyRow) => {
  return {
    task: taskRef(row.task!),
    ...otherEndOf(row),
    kind: row.kind,
    note: row.note,
    ...servedPrincipal({
      row,
      prefix: 'createdBy',
      wire: 'created_by_',
    }),
    created_at: row.createdAt,
  };
};

const dependencyIncludes = () => {
  return [
    { model: db.Task, as: 'task' },
    { model: db.Task, as: 'dependsOnTask' },
    {
      model: db.Decision,
      as: 'dependsOnDecision',
      attributes: ['id', 'publicId', 'status'],
    },
  ];
};

const requireTask = async (args: { id: string }): Promise<TaskInstance> => {
  const task = await findTaskInstance({ id: args.id });
  if (!task) {
    throw notFound({ noun: 'Task', id: args.id, code: 'TASK_NOT_FOUND' });
  }
  return task;
};

/**
 * The task ids from `dependsOn` back to `task` through existing edges, when
 * adding `task → dependsOn` would close a cycle; else null.
 */
const cyclePath = async (args: {
  task: TaskRow;
  dependsOn: TaskRow;
  transaction: Transaction;
}): Promise<string[] | null> => {
  const [rows] = await db.sequelize.query(
    `WITH RECURSIVE reach(id, path) AS (
       SELECT CAST(:from AS integer), ARRAY[CAST(:from AS integer)]
       UNION ALL
       SELECT d.depends_on_task_id, r.path || d.depends_on_task_id
         FROM reach r
         JOIN task_dependencies d ON d.task_id = r.id
        WHERE NOT d.depends_on_task_id = ANY(r.path)
     )
     SELECT path FROM reach WHERE id = :target LIMIT 1`,
    {
      replacements: {
        from: args.dependsOn.id as number,
        target: args.task.id as number,
      },
      transaction: args.transaction,
    }
  );
  const found = (rows as { path: number[] }[])[0];
  if (!found) return null;
  const tasks = await db.Task.findAll({
    where: { id: found.path },
    attributes: ['id', 'publicId'],
    transaction: args.transaction,
  });
  const publicIds = new Map(
    tasks.map((t) => {
      return [t.id as number, t.publicId];
    })
  );
  return [
    args.task.publicId,
    ...found.path.map((id) => {
      return publicIds.get(id)!;
    }),
  ];
};

export const DEFAULT_DEPENDENCY_KIND = 'default';

type OtherEnd =
  { kind: 'task'; row: TaskRow } | { kind: 'decision'; decisionId: string };

/** The task end, checked before the transaction: it cannot change under it. */
const resolveOtherEnd = async (args: {
  task: TaskInstance;
  taskId: string;
  dependsOn: DependencyTarget;
}): Promise<OtherEnd> => {
  if ('decisionId' in args.dependsOn) {
    return { kind: 'decision', decisionId: args.dependsOn.decisionId };
  }
  const { taskId: dependsOnTaskId } = args.dependsOn;
  if (dependsOnTaskId === args.taskId) {
    throw new DomainError(
      'TASK_DEPENDENCY_SELF',
      `Task '${args.taskId}' cannot depend on itself.`
    );
  }
  const row = await db.Task.findOne({
    where: { publicId: dependsOnTaskId, projectId: args.task.projectId },
  });
  if (!row) {
    throw new DomainError(
      'TASK_DEPENDENCY_TARGET_NOT_FOUND',
      `Task '${dependsOnTaskId}' not found in the project of '${args.taskId}'.`,
      { depends_on_task_id: dependsOnTaskId }
    );
  }
  return { kind: 'task', row };
};

const refuseClosedTask = (args: { task: TaskRow; taskId: string }) => {
  if (args.task.status === 'open') return;
  throw new DomainError(
    'TASK_DEPENDENCY_CLOSED',
    `Task '${args.taskId}' is closed.`
  );
};

/**
 * Writes the edge in the open transaction, or answers the one the pair
 * already holds. A task end is refused when it would close a cycle; a
 * decision end when it already settled.
 */
const writeEdge = async (args: {
  task: TaskInstance;
  taskId: string;
  otherEnd: OtherEnd;
  kind?: string;
  note?: string | null;
  principal: TaskPrincipal;
  transaction: Transaction;
}): Promise<{ id: number; created: boolean }> => {
  const { task, otherEnd, transaction } = args;
  const decision =
    otherEnd.kind === 'decision'
      ? await lockDecisionEnd({
          decisionId: otherEnd.decisionId,
          projectId: task.projectId as number,
          transaction,
        })
      : null;
  const column = decision
    ? { dependsOnDecisionId: decision.id as number }
    : { dependsOnTaskId: otherEnd.kind === 'task' ? otherEnd.row.id : null };
  const existing = await db.TaskDependency.findOne({
    where: { taskId: task.id as number, ...column },
    transaction,
  });
  if (existing) {
    log('addTaskDependency: edge exists');
    return { id: existing.id as number, created: false };
  }
  refuseClosedTask({ task, taskId: args.taskId });
  if (decision) refuseSettledDecision(decision);
  if (otherEnd.kind === 'task') {
    const path = await cyclePath({
      task,
      dependsOn: otherEnd.row,
      transaction,
    });
    if (path) {
      throw new DomainError(
        'TASK_DEPENDENCY_CYCLE',
        `Task '${otherEnd.row.publicId}' already depends on '${args.taskId}'.`,
        { path }
      );
    }
  }
  const row = await db.TaskDependency.create(
    {
      taskId: task.id as number,
      ...column,
      kind: args.kind ?? DEFAULT_DEPENDENCY_KIND,
      note: args.note ?? null,
      ...createdByColumns(recordedTaskPrincipal(args.principal)),
    },
    { transaction }
  );
  return { id: row.id as number, created: true };
};

/**
 * `created` is false when the pair already held: the existing edge answers,
 * unchanged, its kind included.
 */
export const addTaskDependency = async (args: {
  taskId: string;
  dependsOn: DependencyTarget;
  kind?: string;
  note?: string | null;
  principal: TaskPrincipal;
}) => {
  log(
    'addTaskDependency: task=%s dependsOn=%o kind=%s',
    args.taskId,
    args.dependsOn,
    args.kind
  );
  const task = await requireTask({ id: args.taskId });
  const otherEnd = await resolveOtherEnd({ ...args, task });

  const { id, created } = await db.sequelize.transaction(async (t) => {
    // One writer per project's graph at a time, so two edges added at once
    // cannot close a cycle neither sees.
    await lockForTransaction({
      sequelize: db.sequelize,
      transaction: t,
      namespace: 'taskDependencyGraph',
      id: task.projectId as number,
    });
    return writeEdge({ ...args, task, otherEnd, transaction: t });
  });

  const row = await db.TaskDependency.findByPk(id, {
    include: dependencyIncludes(),
  });
  return { dependency: mapDependency(row as DependencyRow), created };
};

/** The association each direction lists the other end of an edge through. */
export const DEPENDENCY_OTHER_END = {
  dependencies: 'dependsOnTask',
  dependents: 'task',
} as const;

export type DependencyDirection = keyof typeof DEPENDENCY_OTHER_END;

/**
 * The read policy holds over a task end only: a decision end is shown as its
 * id and status, which reading the waiting task already shows in `readiness`.
 */
const otherEndReadWhere = (
  policyWhere: Record<string, unknown> | undefined
): Record<string | symbol, unknown> => {
  if (!policyWhere || Reflect.ownKeys(policyWhere).length === 0) return {};
  return {
    [Op.or]: [policyWhere, { dependsOnDecisionId: { [Op.ne]: null } }],
  };
};

export const listTaskDependencies = async (args: {
  taskId: string;
  direction: DependencyDirection;
  /** The read policy over the other end, rooted at its association. */
  policyWhere?: Record<string, unknown>;
  limit?: number;
  cursor?: string;
}) => {
  log('listTaskDependencies: task=%s %s', args.taskId, args.direction);
  const task = await requireTask({ id: args.taskId });
  const column =
    args.direction === 'dependencies' ? 'taskId' : 'dependsOnTaskId';
  const otherEnd = DEPENDENCY_OTHER_END[args.direction];
  return paginatedList({
    limit: args.limit,
    cursor: args.cursor,
    filters: { id: args.taskId, direction: args.direction },
    where: {
      [column]: task.id as number,
      ...otherEndReadWhere(args.policyWhere),
    },
    order: [['createdAt', 'ASC']],
    // An edge's identity is its pair; the internal id only orders the page.
    tiebreak: ['id'],
    model: db.TaskDependency,
    query: ({ where, limit, order }) => {
      return db.TaskDependency.findAll({
        where,
        limit,
        order,
        include: dependencyIncludes().map((include) => {
          return include.as === otherEnd
            ? {
                ...include,
                include: [
                  { model: db.Workflow, as: 'workflow', attributes: [] },
                ],
              }
            : include;
        }),
      });
    },
    map: (row) => {
      return mapDependency(row as DependencyRow);
    },
  });
};

/** The edge a removal names, with what it held up, inside its transaction. */
const findEdge = async (args: {
  task: TaskInstance;
  dependsOn: DependencyTarget;
  transaction: Transaction;
}): Promise<DependencyRow | null> => {
  const include =
    'decisionId' in args.dependsOn
      ? {
          model: db.Decision,
          as: 'dependsOnDecision',
          where: { publicId: args.dependsOn.decisionId },
        }
      : {
          model: db.Task,
          as: 'dependsOnTask',
          where: { publicId: args.dependsOn.taskId },
        };
  return (await db.TaskDependency.findOne({
    where: { taskId: args.task.id as number },
    include: [include],
    transaction: args.transaction,
  })) as DependencyRow | null;
};

/** Idempotent: an edge already gone, or an end it named, removes nothing. */
export const removeTaskDependency = async (args: {
  taskId: string;
  dependsOn: DependencyTarget;
}): Promise<void> => {
  log(
    'removeTaskDependency: task=%s dependsOn=%o',
    args.taskId,
    args.dependsOn
  );
  const task = await requireTask({ id: args.taskId });
  const removed = await db.sequelize.transaction(async (t) => {
    const row = await findEdge({
      task,
      dependsOn: args.dependsOn,
      transaction: t,
    });
    if (!row) {
      log('removeTaskDependency: no edge');
      return null;
    }
    await row.destroy({ transaction: t });
    const decision = row.dependsOnDecision;
    const dependsOn = row.dependsOnTask;
    // A closed or settled end held nothing, and a closed dependent held
    // nothing up: removing either frees and releases nothing.
    if (decision ? !isOpenDecision(decision) : dependsOn?.status !== 'open') {
      return null;
    }
    const freed = await freedAmong({
      candidateIds: [task.id as number],
      transaction: t,
    });
    const unheld =
      dependsOn && task.status === 'open'
        ? await unheldAmong({
            candidateIds: [dependsOn.id as number],
            transaction: t,
          })
        : [];
    const cause = decision
      ? { decision_id: decision.publicId, status: decision.status }
      : { task_id: dependsOn!.publicId, state: dependsOn!.state };
    const projectId = task.projectId as number;
    const unblocked = {
      moment: 'unblocked',
      taskIds: freed,
      projectId,
      cause,
    } as const;
    const released = {
      moment: 'unheld',
      taskIds: unheld,
      projectId,
      cause: { task_id: task.publicId, state: task.state },
    } as const;
    await emitEvents({
      events: [
        ...(await dependencyMomentEvents({ ...unblocked, transaction: t })),
        ...(await dependencyMomentEvents({ ...released, transaction: t })),
      ],
      transaction: t,
    });
    return [unblocked, released];
  });
  for (const moment of removed ?? []) {
    await fireDependencyMoment({ ...moment, chainDepth: 0 });
  }
};
