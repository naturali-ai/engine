import type { Sender } from '@naturali/control';
import createDebug from 'debug';

import { db } from '../db';
import { notFound } from '../errors';
import { assertPerson, assertReason } from './actionStops';
import { DATABASE_NOW, databaseNow } from './databaseTime';
import type { Transaction } from './dbTransaction';
import { emitResourceEvent } from './eventBus';
import { type Page, paginatedList } from './pagination';
import { lockHolds, type ProjectRef, writeInProject } from './projectHold';
import { type ProjectScope, projectScopeWhere } from './projectScope';
import { rowSrn } from './srnNames';

/**
 * The legal holds of a project: each made, released once, and announced. What
 * one keeps from being erased is asked in `projectHold.ts`.
 */

const log = createDebug('naturali-engine:supervisions');

type HoldRow = InstanceType<(typeof db)['LegalHold']>;

const include = () => {
  return [{ model: db.Project, as: 'project' }];
};

const mapHold = (row: HoldRow) => {
  return {
    id: row.publicId,
    srn: rowSrn({ type: 'legal_hold', row }),
    project_id: row.project.publicId,
    reason: row.reason,
    created_by: row.createdBy as Sender,
    created_at: row.createdAt,
    released_by: row.releasedBy as Sender | null,
    released_at: row.releasedAt,
  };
};

type MappedHold = ReturnType<typeof mapHold>;

export const legalHoldNotFound = (id: string) => {
  return notFound({ noun: 'Legal hold', id });
};

const loadHold = async (args: {
  id: string;
  transaction?: Transaction;
}): Promise<HoldRow> => {
  const { id, transaction } = args;
  const row = await db.LegalHold.findOne({
    where: { publicId: id },
    include: include(),
    transaction,
  });
  if (!row) throw legalHoldNotFound(id);
  return row;
};

export const getLegalHold = async (args: {
  id: string;
}): Promise<MappedHold> => {
  return mapHold(await loadHold(args));
};

const emitHoldEvent = async (args: {
  type: 'legal_holds.created' | 'legal_holds.released';
  id: string;
  transaction: Transaction;
}): Promise<void> => {
  const { type, id, transaction } = args;
  const row = await loadHold({ id, transaction });
  await emitResourceEvent({
    transaction,
    type,
    projectId: row.projectId,
    projectPublicId: row.project.publicId,
    resourceType: 'legal_hold',
    resourceId: id,
    data: {
      id,
      project_id: row.project.publicId,
      created_at: row.createdAt,
      released_at: row.releasedAt,
    },
  });
};

export const listLegalHolds = async (args: {
  projectIds: ProjectScope;
  limit?: number;
  cursor?: string;
}): Promise<Page<MappedHold>> => {
  const { limit, cursor, ...filters } = args;
  const { projectIds } = filters;
  log('listLegalHolds: projects=%o', projectIds);
  return paginatedList({
    limit,
    cursor,
    filters,
    where: projectScopeWhere({ projectIds }),
    order: [['createdAt', 'DESC']],
    model: db.LegalHold,
    query: ({ where, limit: rows, order }) => {
      return db.LegalHold.findAll({
        where,
        include: include(),
        order,
        limit: rows,
      });
    },
    map: mapHold,
  });
};

/** Once it answers, an erasure either ended before it or is refused by it. */
export const createLegalHold = async (
  args: ProjectRef & { reason: string; sender: Sender }
): Promise<MappedHold> => {
  const { projectId, projectPublicId, reason, sender } = args;
  assertReason(reason);
  log('createLegalHold: projectId=%d', projectId);
  const id = await writeInProject({
    projectId,
    projectPublicId,
    write: async (transaction) => {
      await lockHolds({ projectId, transaction });
      const createdAt = await databaseNow(transaction);
      const { publicId } = await db.LegalHold.create(
        { projectId, reason, createdBy: sender, createdAt },
        { transaction }
      );
      await emitHoldEvent({
        type: 'legal_holds.created',
        id: publicId,
        transaction,
      });
      return publicId;
    },
  });
  return getLegalHold({ id });
};

/** Once: a hold already released stays as its first release left it. */
export const releaseLegalHold = async (args: {
  id: string;
  sender: Sender;
}): Promise<MappedHold> => {
  const { id, sender } = args;
  assertPerson({ sender, what: 'legal hold' });
  log('releaseLegalHold: id=%s', id);
  const { projectId, project } = await loadHold({ id });
  await writeInProject({
    projectId,
    projectPublicId: project.publicId,
    write: async (transaction) => {
      const [released] = await db.LegalHold.update(
        { releasedBy: sender, releasedAt: db.sequelize.literal(DATABASE_NOW) },
        { where: { publicId: id, releasedAt: null }, transaction }
      );
      if (released === 0) return;
      await emitHoldEvent({ type: 'legal_holds.released', id, transaction });
    },
  });
  return getLegalHold({ id });
};
