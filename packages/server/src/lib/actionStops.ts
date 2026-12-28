import { isDeepStrictEqual } from 'node:util';

import {
  canonicalJson,
  CanonicalJsonError,
  type Sender,
} from '@naturali/control';
import createDebug from 'debug';

import { db } from '../db';
import { DomainError, notFound } from '../errors';
import { DATABASE_NOW, databaseNow } from './databaseTime';
import type { Transaction } from './dbTransaction';
import { emitResourceEvent } from './eventBus';
import { idempotencyKeyReused } from './idempotencyClaim';
import { type Page, paginatedList } from './pagination';
import { awaitDecisions, type ProjectRef, writeInProject } from './projectHold';
import { type ProjectScope, projectScopeWhere } from './projectScope';
import { rowSrn } from './srnNames';
import { isUniqueViolationOf } from './uniqueViolation';

/**
 * The stops of a project: each made, released once, and announced. What they
 * hold is said in `supervisionHolds.ts`.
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

type MappedStop = ReturnType<typeof mapStop>;

export const actionStopNotFound = (id: string) => {
  return notFound({ noun: 'Action stop', id });
};

const loadStop = async (args: {
  id: string;
  transaction?: Transaction;
}): Promise<StopRow> => {
  const { id, transaction } = args;
  const row = await db.ActionStop.findOne({
    where: { publicId: id },
    include: include(),
    transaction,
  });
  if (!row) throw actionStopNotFound(id);
  return row;
};

export const getActionStop = async (args: {
  id: string;
}): Promise<MappedStop> => {
  return mapStop(await loadStop(args));
};

/** With the write it announces, which waits for no decision under way. */
const emitStopEvent = async (args: {
  type: 'action_stops.created' | 'action_stops.released';
  id: string;
  transaction: Transaction;
}): Promise<void> => {
  const { type, id, transaction } = args;
  const row = await loadStop({ id, transaction });
  await emitResourceEvent({
    transaction,
    type,
    projectId: row.projectId,
    projectPublicId: row.project.publicId,
    resourceType: 'action_stop',
    resourceId: id,
    data: {
      id,
      project_id: row.project.publicId,
      created_at: row.createdAt,
      released_at: row.releasedAt,
    },
  });
};

export const listActionStops = async (args: {
  projectIds: ProjectScope;
  limit?: number;
  cursor?: string;
}): Promise<Page<MappedStop>> => {
  const { limit, cursor, ...filters } = args;
  const { projectIds } = filters;
  log('listActionStops: projects=%o', projectIds);
  return paginatedList({
    limit,
    cursor,
    filters,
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

type Stop = ProjectRef & {
  reason: string;
  sender: Sender;
  idempotencyKey: string | undefined;
};

/** Stored altered, it would not be the reason that was given. */
export const assertReason = (reason: string): void => {
  try {
    canonicalJson(reason);
  } catch (error) {
    if (!(error instanceof CanonicalJsonError)) throw error;
    const message = `The reason is refused: ${error.message}.`;
    throw new DomainError('VALIDATION_FAILED', message, { field: 'reason' });
  }
};

const KEY_INDEX = 'action_stops_project_id_idempotency_key_identity_unique';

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

const writeStop = (args: Stop): Promise<{ id: string; created: boolean }> => {
  const { projectId, reason, sender, idempotencyKey } = args;
  return writeInProject({
    ...args,
    write: async (transaction) => {
      const replayed = await replayOf({ ...args, transaction });
      if (replayed !== null) return { id: replayed, created: false };
      const createdAt = await databaseNow(transaction);
      const { publicId: id } = await db.ActionStop.create(
        { projectId, reason, createdBy: sender, createdAt, idempotencyKey },
        { transaction }
      );
      await emitStopEvent({ type: 'action_stops.created', id, transaction });
      return { id, created: true };
    },
  });
};

export const stopActions = async (
  args: Stop
): Promise<{ stop: MappedStop; created: boolean }> => {
  assertReason(args.reason);
  log('stopActions: projectId=%d', args.projectId);
  const { id, created } = await writeStop(args).catch((error: unknown) => {
    // The same request, sent at once, was written first: it is there to answer.
    if (!isUniqueViolationOf({ error, index: KEY_INDEX })) throw error;
    return writeStop(args);
  });
  await awaitDecisions(args);
  return { stop: await getActionStop({ id }), created };
};

/** Who releases: to stop or to hold is for anyone the policies let. */
export const assertPerson = (args: { sender: Sender; what: string }): void => {
  if (args.sender.kind === 'human') return;
  throw new DomainError(
    'SUPERVISION_ROLE_FORBIDDEN',
    `Only a person signed in as themselves releases a ${args.what}.`
  );
};

/** Once: a stop already released stays as its first release left it. */
export const releaseStop = async (args: {
  id: string;
  sender: Sender;
}): Promise<MappedStop> => {
  const { id, sender } = args;
  assertPerson({ sender, what: 'stop' });
  log('releaseStop: id=%s', id);
  const { projectId, project } = await loadStop({ id });
  await writeInProject({
    projectId,
    projectPublicId: project.publicId,
    write: async (transaction) => {
      const [released] = await db.ActionStop.update(
        { releasedBy: sender, releasedAt: db.sequelize.literal(DATABASE_NOW) },
        { where: { publicId: id, releasedAt: null }, transaction }
      );
      if (released === 0) return;
      await emitStopEvent({ type: 'action_stops.released', id, transaction });
    },
  });
  return getActionStop({ id });
};
