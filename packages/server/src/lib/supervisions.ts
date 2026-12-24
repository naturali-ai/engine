import type { Memory } from '@naturali/control';
import createDebug from 'debug';

import { db } from '../db';
import { notFound } from '../errors';
import { type Page, paginatedList } from './pagination';
import { type ProjectScope, projectScopeWhere } from './projectScope';
import { rowSrn } from './srnNames';

const log = createDebug('naturali-engine:supervisions');

export type SupervisionRow = InstanceType<(typeof db)['Supervision']>;

const includes = (args: { withContent: boolean }) => {
  return [
    { model: db.Project, as: 'project' },
    {
      model: db.SupervisionKindVersion,
      as: 'kind',
      ...(args.withContent ? {} : { attributes: { exclude: ['content'] } }),
    },
  ];
};

export const mapSupervision = (row: SupervisionRow) => {
  const { kind } = row;
  const { state, open_action } = row.memory as Memory;
  return {
    id: row.publicId,
    srn: rowSrn({ type: 'supervision', row }),
    project_id: row.project.publicId,
    kind: {
      id: kind.publicId,
      key: kind.key,
      version: kind.version,
      digest: kind.digest,
    },
    subject: row.subject,
    config: row.config,
    generation: row.generation,
    state,
    status: row.status,
    open_action: open_action === 0 ? null : open_action,
    memory: row.memory,
    head: row.head,
    // No one wakes a closed one, whatever deadline it had.
    next_wake_at: row.closedAt ? null : row.nextWakeAt,
    created_at: row.createdAt,
    last_evaluated_at: row.lastEvaluatedAt,
    closed_at: row.closedAt,
  };
};

export type MappedSupervision = ReturnType<typeof mapSupervision>;

export const supervisionNotFound = (id: string) => {
  return notFound({ noun: 'Supervision', id });
};

/** The supervision with its kind's `content`, which never changes. */
export const loadSupervision = async (id: string): Promise<SupervisionRow> => {
  const row = await db.Supervision.findOne({
    where: { publicId: id },
    include: includes({ withContent: true }),
  });
  if (!row) throw supervisionNotFound(id);
  return row;
};

export const listSupervisions = async (args: {
  projectIds: ProjectScope;
  kind?: string;
  status?: string;
  subject?: string;
  limit?: number;
  cursor?: string;
}): Promise<Page<MappedSupervision>> => {
  const { projectIds, kind, status, subject, limit, cursor } = args;
  log('listSupervisions: projects=%o', projectIds);
  return paginatedList({
    limit,
    cursor,
    filters: { projectIds, kind, status, subject },
    where: {
      ...projectScopeWhere({ projectIds }),
      ...(kind === undefined ? {} : { kindKey: kind }),
      ...(status === undefined ? {} : { status }),
      ...(subject === undefined ? {} : { subject }),
    },
    order: [['createdAt', 'DESC']],
    query: ({ where, limit: rows, order }) => {
      return db.Supervision.findAll({
        where,
        include: includes({ withContent: false }),
        order,
        limit: rows,
      });
    },
    map: mapSupervision,
  });
};
