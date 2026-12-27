import type { JsonObject, Memory } from '@naturali/control';
import { Op, Sequelize } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { notFound } from '../errors';
import { type Page, paginatedList } from './pagination';
import { type ProjectScope, projectScopeWhere } from './projectScope';
import { rowSrn } from './srnNames';
import { IS_DUE } from './supervisionDue';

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
 * The last action is open and within its deadline. `IS NOT NULL` spares asking
 * what holds each supervision without an action.
 */
const IS_IN_TIME = `("Supervision"."action_until" IS NOT NULL
  AND "Supervision"."action_until" > statement_timestamp())`;

/**
 * The project has no stop that the decision of the last action did not see.
 * Counted, so no clock says which came first.
 */
const IS_UNSTOPPED = `((
    SELECT count(*) FROM action_stops stop
     WHERE stop.project_id = "Supervision"."project_id"
  ) = (
    SELECT stops_seen FROM supervision_records
     WHERE supervision_id = "Supervision"."id"
       AND generation = "Supervision"."last_action_generation"))`;

/**
 * What keeps the last action from being done, or null. The stop is said before
 * the pause: no resume ends it.
 */
const HELD_BY = `(CASE
  WHEN ${IS_UNSTOPPED} IS NOT TRUE THEN 'stopped'
  WHEN EXISTS (
    SELECT FROM projects paused
     WHERE paused.id = "Supervision"."project_id"
       AND paused.paused_at IS NOT NULL) THEN 'paused' END)`;

const IS_PENDING = `(${IS_IN_TIME} AND ${HELD_BY} IS NULL)`;
const IS_SUSPENDED = `(${IS_IN_TIME} AND ${HELD_BY} IS NOT NULL)`;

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

const ACTION = `CASE WHEN ${IS_IN_TIME} THEN (${recordAt(
  '"Supervision"."last_action_generation"',
  `'generation', generation, 'action', action, 'held_by', ${HELD_BY}`
)}) END`;

const PERSON = `(${recordAt(
  CALLED_BY,
  `'reason', record->'decision'->>'reason', 'since', record->>'evaluated_at'`
)})`;

/** What only the records and the stops say, read with the supervision. */
const attributes = {
  include: [
    [Sequelize.literal(ACTION), 'actionInTime'],
    [Sequelize.literal(PERSON), 'needsPerson'],
  ] as [ReturnType<typeof Sequelize.literal>, string][],
};

type ActionInTime = {
  generation: number;
  action: JsonObject;
  held_by: 'stopped' | 'paused' | null;
};
type NeedsPerson = { reason: string; since: string };

/** The action in time, as the one field of the two that says it. */
const actionOf = (row: SupervisionRow) => {
  const last = row.get('actionInTime') as ActionInTime | null;
  if (!last) {
    return { pending_action: null, suspended_action: null };
  }
  const { held_by: reason, ...said } = last;
  const action = { ...said, until: row.actionUntil as Date };
  return {
    pending_action: reason ? null : action,
    suspended_action: reason && { ...action, reason },
  };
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
    ...actionOf(row),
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
  suspendedAction?: boolean;
  needsPerson?: boolean;
  due?: boolean;
  limit?: number;
  cursor?: string;
}): Promise<Page<MappedSupervision>> => {
  const { limit, cursor, ...filters } = args;
  const { projectIds, kind, subject } = filters;
  log('listSupervisions: projects=%o', projectIds);
  return paginatedList({
    limit,
    cursor,
    filters,
    where: {
      ...projectScopeWhere({ projectIds }),
      ...(kind === undefined ? {} : { kindKey: kind }),
      ...(subject === undefined ? {} : { subject }),
      [Op.and]: [
        ...isOrNot(IS_PENDING, filters.pendingAction),
        ...isOrNot(IS_SUSPENDED, filters.suspendedAction),
        ...isOrNot(NEEDS_PERSON, filters.needsPerson),
        ...isOrNot(IS_DUE, filters.due),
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
