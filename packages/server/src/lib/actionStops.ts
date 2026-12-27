import { isDeepStrictEqual } from 'node:util';

import {
  canonicalJson,
  CanonicalJsonError,
  type Sender,
} from '@naturali/control';
import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { DomainError, notFound } from '../errors';
import { tryShareForTransaction } from './advisoryLocks';
import { DATABASE_NOW, databaseNow } from './databaseTime';
import type { Transaction } from './dbTransaction';
import { idempotencyKeyReused } from './idempotencyClaim';
import { type Page, paginatedList } from './pagination';
import { lockActions, type ProjectRef, writeInProject } from './projectHold';
import { type ProjectScope, projectScopeWhere } from './projectScope';
import { rowSrn } from './srnNames';

/**
 * What holds the actions of a project: its stops and its pause. A decision
 * reads them under the shared lock, and whoever stops or pauses takes the
 * exclusive one, so none acts after it answers.
 */

const log = createDebug('naturali-engine:supervisions');

type StopRow = InstanceType<(typeof db)['ActionStop']>;

const include = () => {
  return [{ model: db.Project, as: 'project' }];
};

const mapStop = (row: StopRow) => {
  return {
    id: row.publicId,
    srn: rowSrn({ type: 'action_stop', row }),
    project_id: row.project.publicId,
    reason: row.reason,
    created_by: row.createdBy as Sender,
    created_at: row.createdAt,
    released_by: row.releasedBy as Sender | null,
    released_at: row.releasedAt,
  };
};

export type MappedStop = ReturnType<typeof mapStop>;

export const actionStopNotFound = (id: string) => {
  return notFound({ noun: 'Action stop', id });
};

export const getActionStop = async (args: {
  id: string;
}): Promise<MappedStop> => {
  const row = await db.ActionStop.findOne({
    where: { publicId: args.id },
    include: include(),
  });
  if (!row) throw actionStopNotFound(args.id);
  return mapStop(row);
};

export const listActionStops = async (args: {
  projectIds: ProjectScope;
  limit?: number;
  cursor?: string;
}): Promise<Page<MappedStop>> => {
  const { projectIds, limit, cursor } = args;
  log('listActionStops: projects=%o', projectIds);
  return paginatedList({
    limit,
    cursor,
    filters: { projectIds },
    where: projectScopeWhere({ projectIds }),
    order: [['createdAt', 'DESC']],
    model: db.ActionStop,
    query: ({ where, limit: rows, order }) => {
      return db.ActionStop.findAll({
        where,
        include: include(),
        order,
        limit: rows,
      });
    },
    map: mapStop,
  });
};

/**
 * Never before what was decided, even where the clock went back: a stop ends
 * every action decided until it, and a release brings none back.
 */
const stopTime = async (args: {
  projectId: number;
  transaction: Transaction;
}): Promise<Date> => {
  const { projectId, transaction } = args;
  const now = await databaseNow(transaction);
  const last = await db.Supervision.findOne({
    where: { projectId, lastEvaluatedAt: { [Op.gt]: now } },
    order: [['lastEvaluatedAt', 'DESC']],
    transaction,
  });
  return last ? last.lastEvaluatedAt : now;
};

type Stop = ProjectRef & {
  reason: string;
  sender: Sender;
  idempotencyKey: string | undefined;
};

/** Stored altered, a retry would not find its own reason. */
const assertReason = (reason: string): void => {
  try {
    canonicalJson(reason);
  } catch (error) {
    if (!(error instanceof CanonicalJsonError)) throw error;
    const message = `The stop is refused: ${error.message}.`;
    throw new DomainError('VALIDATION_FAILED', message, { field: 'reason' });
  }
};

/** The id of the stop the key already made, or null. */
const replayOf = async (
  args: Stop & { transaction: Transaction }
): Promise<string | null> => {
  const { projectId, reason, sender, idempotencyKey, transaction } = args;
  if (idempotencyKey === undefined) return null;
  const row = await db.ActionStop.findOne({
    where: {
      projectId,
      idempotencyKey,
      createdBy: { identity: sender.identity },
    },
    transaction,
  });
  if (!row) return null;
  if (row.reason !== reason || !isDeepStrictEqual(row.createdBy, sender)) {
    throw idempotencyKeyReused({ idempotencyKey, claimedBy: 'stop' });
  }
  return row.publicId;
};

export const stopActions = async (
  args: Stop
): Promise<{ stop: MappedStop; created: boolean }> => {
  const { projectId, reason, sender, idempotencyKey } = args;
  assertReason(reason);
  log('stopActions: projectId=%d', projectId);
  const { id, created } = await writeInProject({
    ...args,
    write: async (transaction) => {
      await lockActions({ projectId, transaction });
      const replayed = await replayOf({ ...args, transaction });
      if (replayed !== null) return { id: replayed, created: false };
      const createdAt = await stopTime({ projectId, transaction });
      const { publicId } = await db.ActionStop.create(
        { projectId, reason, createdBy: sender, createdAt, idempotencyKey },
        { transaction }
      );
      return { id: publicId, created: true };
    },
  });
  return { stop: await getActionStop({ id }), created };
};

/** Once: a stop already released stays as its first release left it. */
export const releaseStop = async (args: {
  id: string;
  sender: Sender;
}): Promise<MappedStop> => {
  const { id, sender } = args;
  if (sender.kind !== 'human') {
    throw new DomainError(
      'SUPERVISION_ROLE_FORBIDDEN',
      'Only a person signed in as themselves releases a stop.'
    );
  }
  log('releaseStop: id=%s', id);
  await db.ActionStop.update(
    { releasedBy: sender, releasedAt: db.sequelize.literal(DATABASE_NOW) },
    { where: { publicId: id, releasedAt: null } }
  );
  return getActionStop({ id });
};

/** What holds actions as the transaction sees it: a stop, or the pause. */
export const activeStop = async (args: {
  projectId: number;
  transaction: Transaction;
}): Promise<{ id: string } | null> => {
  const { projectId, transaction } = args;
  const row = await db.ActionStop.findOne({
    where: { projectId, releasedAt: null },
    order: [['id', 'ASC']],
    transaction,
  });
  if (row) return { id: row.publicId };
  const paused = await db.Project.findOne({
    where: { id: projectId, pausedAt: { [Op.ne]: null } },
    attributes: ['publicId'],
    transaction,
  });
  return paused && { id: paused.publicId };
};

/**
 * An active stop, or null, that no other can precede until the transaction
 * ends. False at once while one is being made: who decides never waits.
 */
export const readStop = async (args: {
  projectId: number;
  transaction: Transaction;
}): Promise<{ id: string } | null | false> => {
  const { projectId, transaction } = args;
  const held = await tryShareForTransaction({
    sequelize: db.sequelize,
    transaction,
    namespace: 'actionStop',
    id: projectId,
  });
  if (!held) return false;
  return activeStop({ projectId, transaction });
};
