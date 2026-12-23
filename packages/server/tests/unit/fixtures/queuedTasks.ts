import { db } from 'src/db';
import { evalQueue } from 'src/lib/evaluationQueue';
import { orchestrationQueue } from 'src/lib/orchestrationQueue';

type Row = InstanceType<typeof db.QueueItem>;

/** What a test asks a queue's rows for, by its module's own names. */
type RunTaskWhere = {
  id?: number;
  orchestrationRunId?: number;
  claimedAt?: null;
};
type EvalTaskWhere = { evalRunId?: number };

const runTaskFilter = (where: RunTaskWhere) => {
  const { orchestrationRunId, ...columns } = where;
  return {
    ...columns,
    queue: orchestrationQueue.name,
    ...(orchestrationRunId !== undefined && {
      groupKey: String(orchestrationRunId),
    }),
  };
};

const evalTaskFilter = (where: EvalTaskWhere) => {
  return {
    queue: evalQueue.name,
    ...(where.evalRunId !== undefined && {
      groupKey: String(where.evalRunId),
    }),
  };
};

const toRunTask = (row: Row) => {
  return {
    id: row.id as number,
    kind: row.payload.kind,
    attempts: row.attempts,
    claimedAt: row.claimedAt,
    leaseExpiresAt: row.leaseExpiresAt,
  };
};

/** The orchestration queue's rows on the internal queue. */
export const runTaskRows = {
  count: (args: { where: RunTaskWhere }) => {
    return db.QueueItem.count({ where: runTaskFilter(args.where) });
  },
  findAll: async (args: { where: RunTaskWhere }) => {
    const rows = await db.QueueItem.findAll({
      where: runTaskFilter(args.where),
    });
    return rows.map(toRunTask);
  },
  findOne: async (args: { where: RunTaskWhere }) => {
    const row = await db.QueueItem.findOne({
      where: runTaskFilter(args.where),
    });
    return row && toRunTask(row);
  },
  findByPk: (id: number) => {
    return runTaskRows.findOne({ where: { id } });
  },
  destroy: (args: { where: RunTaskWhere }) => {
    return db.QueueItem.destroy({ where: runTaskFilter(args.where) });
  },
};

/** The eval queue's rows on the internal queue. */
export const evalTaskRows = {
  count: (args: { where: EvalTaskWhere }) => {
    return db.QueueItem.count({ where: evalTaskFilter(args.where) });
  },
  /** A task delivered `attempts` times before, due at `availableAt`. */
  create: async (args: {
    evalRunId: number;
    datasetItemId: number;
    availableAt: Date;
    attempts: number;
  }): Promise<void> => {
    await db.QueueItem.create({
      queue: evalQueue.name,
      groupKey: String(args.evalRunId),
      payload: { datasetItemId: args.datasetItemId },
      availableAt: args.availableAt,
      attempts: args.attempts,
    });
  },
  destroy: (args: { where: EvalTaskWhere }) => {
    return db.QueueItem.destroy({ where: evalTaskFilter(args.where) });
  },
};
