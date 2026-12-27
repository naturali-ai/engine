import type { JsonObject, Memory } from '@naturali/control';
import { Op, Sequelize } from '@ttoss/postgresdb';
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

/**
 * The last action may still be done: the project is not paused, and has no stop
 * its decision did not see. Counted, so no clock says which came first. `IS NOT
 * NULL` spares counting for each supervision without an action.
 */
const IS_PENDING = `("Supervision"."action_until" IS NOT NULL
  AND "Supervision"."action_until" > statement_timestamp()
  AND NOT EXISTS (
    SELECT FROM projects paused
     WHERE paused.id = "Supervision"."project_id"
       AND paused.paused_at IS NOT NULL)
  AND (
    SELECT count(*) FROM action_stops stop
     WHERE stop.project_id = "Supervision"."project_id"
  ) = (
    SELECT stops_seen FROM supervision_records
     WHERE supervision_id = "Supervision"."id"
       AND generation = "Supervision"."last_action_generation"))`;

/** A review is said before what keeps the clock from deciding. */
const CALLED_BY = `COALESCE("Supervision"."review_generation",
                            "Supervision"."stuck_generation")`;

const NEEDS_PERSON = `("Supervision"."review_generation" IS NOT NULL
  OR "Supervision"."stuck_generation" IS NOT NULL)`;

const recordAt = (generation: string, shape: string): string => {
  return `SELECT json_build_object(${shape}) FROM supervision_records
           WHERE supervision_id = "Supervision"."id"
             AND generation = ${generation}`;
};

const ACTION = `CASE WHEN ${IS_PENDING} THEN (${recordAt(
  '"Supervision"."last_action_generation"',
  `'generation', generation, 'action', action`
)}) END`;

const PERSON = `(${recordAt(
  CALLED_BY,
  `'reason', record->'decision'->>'reason', 'since', record->>'evaluated_at'`
)})`;

/** What only the records and the stops say, read with the supervision. */
const attributes = {
  include: [
    [Sequelize.literal(ACTION), 'pendingAction'],
    [Sequelize.literal(PERSON), 'needsPerson'],
  ] as [ReturnType<typeof Sequelize.literal>, string][],
};

type PendingAction = { generation: number; action: JsonObject };
type NeedsPerson = { reason: string; since: string };

const pendingActionOf = (row: SupervisionRow) => {
  const pending = row.get('pendingAction') as PendingAction | null;
  return pending && { ...pending, until: row.actionUntil as Date };
};

const mapSupervision = (row: SupervisionRow) => {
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
    pending_action: pendingActionOf(row),
    needs_person: row.get('needsPerson') as NeedsPerson | null,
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

/**
 * The supervision with its kind's `content`, which never changes. The columns
 * alone, so one altered past being shown still loads, to be audited.
 */
export const loadSupervision = async (id: string): Promise<SupervisionRow> => {
  const row = await db.Supervision.findOne({
    where: { publicId: id },
    include: includes({ withContent: true }),
  });
  if (!row) throw supervisionNotFound(id);
  return row;
};

export const getSupervision = async (
  id: string
): Promise<MappedSupervision> => {
  const row = await db.Supervision.findOne({
    attributes,
    where: { publicId: id },
    include: includes({ withContent: false }),
  });
  if (!row) throw supervisionNotFound(id);
  return mapSupervision(row);
};

/** `true` is written bare, so that a partial index answers it. */
const isOrNot = (condition: string, wanted: boolean | undefined) => {
  if (wanted === undefined) return [];
  return [Sequelize.literal(wanted ? condition : `${condition} IS NOT TRUE`)];
};

export const listSupervisions = async (args: {
  projectIds: ProjectScope;
  kind?: string;
  subject?: string;
  pendingAction?: boolean;
  needsPerson?: boolean;
  limit?: number;
  cursor?: string;
}): Promise<Page<MappedSupervision>> => {
  const { projectIds, kind, subject, limit, cursor } = args;
  const { pendingAction, needsPerson } = args;
  log('listSupervisions: projects=%o', projectIds);
  return paginatedList({
    limit,
    cursor,
    filters: { projectIds, kind, subject, pendingAction, needsPerson },
    where: {
      ...projectScopeWhere({ projectIds }),
      ...(kind === undefined ? {} : { kindKey: kind }),
      ...(subject === undefined ? {} : { subject }),
      [Op.and]: [
        ...isOrNot(IS_PENDING, pendingAction),
        ...isOrNot(NEEDS_PERSON, needsPerson),
      ],
    },
    order: [['createdAt', 'DESC']],
    model: db.Supervision,
    query: ({ where, limit: rows, order }) => {
      return db.Supervision.findAll({
        attributes,
        where,
        include: includes({ withContent: false }),
        order,
        limit: rows,
      });
    },
    map: mapSupervision,
  });
};
