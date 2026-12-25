import type { Observation, StoredObservation } from '@naturali/control';
import createDebug from 'debug';

import { db } from '../db';
import { notFound } from '../errors';
import type { Transaction } from './dbTransaction';
import { type Page, paginatedList } from './pagination';
import { type ProjectScope, projectScopeWhere } from './projectScope';
import { rowSrn } from './srnNames';
import { timeRangeWhere } from './timeRange';

const log = createDebug('naturali-engine:observations');

export type ObservationRow = InstanceType<(typeof db)['Observation']>;

type StreamFilter = {
  subject?: string;
  name?: string;
  observerIdentity?: string;
};

/**
 * A filter of the streams names the projects too, as their index begins with
 * it. With no filter it would only mislead the planner about a small project.
 */
const buildIncludes = (
  args: { stream?: StreamFilter; projectIds?: ProjectScope } = {}
) => {
  const { stream = {}, projectIds } = args;
  const filtered = Object.keys(stream).length > 0;
  return [
    { model: db.Project, as: 'project' },
    {
      model: db.ObservationStream,
      as: 'stream',
      required: true,
      ...(filtered
        ? { where: { ...stream, ...projectScopeWhere({ projectIds }) } }
        : {}),
    },
    { model: db.Observation, as: 'withdraws', attributes: ['publicId'] },
    { model: db.Observation, as: 'withdrawnBy', attributes: ['publicId'] },
  ];
};

export const mapObservation = (row: ObservationRow) => {
  return {
    id: row.publicId,
    srn: rowSrn({ type: 'observation', row }),
    project_id: row.project.publicId,
    stream_id: row.stream.publicId,
    stream_seq: row.streamSeq,
    subject: row.stream.subject,
    name: row.stream.name,
    revision: row.revision,
    value: row.value,
    observed_at: row.observedAt,
    recorded_at: row.recordedAt,
    valid_until: row.validUntil,
    causation: row.causation,
    withdraws: row.withdraws?.publicId ?? null,
    withdrawn_by: row.withdrawnBy?.publicId ?? null,
    observer: {
      type: row.observerType,
      id: row.observerId,
      kind: row.observerKind,
      identity: row.observerIdentity,
    },
    value_commitment: row.valueCommitment,
  };
};

export type MappedObservation = ReturnType<typeof mapObservation>;

export const findObservation = (args: {
  where: Record<string, unknown>;
  transaction?: Transaction;
}): Promise<ObservationRow | null> => {
  return db.Observation.findOne({ ...args, include: buildIncludes() });
};

export const observationNotFound = (id: string) => {
  return notFound({ noun: 'Observation', id });
};

export const getObservation = async (args: {
  id: string;
}): Promise<MappedObservation> => {
  log('getObservation: id=%s', args.id);
  const row = await findObservation({ where: { publicId: args.id } });
  if (!row) throw observationNotFound(args.id);
  return mapObservation(row);
};

/** Those of the ids, each with what its digests commit to. */
export const observationsForAudit = async (args: {
  ids: string[];
}): Promise<Map<string, StoredObservation>> => {
  const rows = await db.Observation.findAll({
    where: { publicId: args.ids },
    include: buildIncludes(),
  });
  return new Map(
    rows.map((row) => {
      const reading = mapObservation(row);
      const { id: observation_id, stream_id, stream_seq, withdraws } = reading;
      const { subject, name, revision, causation } = reading;
      const body = {
        observation_id,
        stream_id,
        stream_seq,
        subject,
        name,
        revision,
        value: row.value as Observation['value'],
        observed_at: row.observedAt.toISOString(),
        recorded_at: row.recordedAt.toISOString(),
        valid_until: row.validUntil && row.validUntil.toISOString(),
        causation,
        withdraws,
      };
      const observer = reading.observer as Observation['observer'];
      const { valueSalt: salt, observerSalt: observer_salt } = row;
      const stored = { observation_id, body, salt, observer, observer_salt };
      return [observation_id, stored];
    })
  );
};

export const listObservations = async (args: {
  projectIds: ProjectScope;
  subject?: string;
  name?: string;
  revision?: string;
  observer?: string;
  from?: Date;
  to?: Date;
  limit?: number;
  cursor?: string;
}): Promise<Page<MappedObservation>> => {
  const { projectIds, subject, name, revision, observer, from, to } = args;
  const recordedAt = timeRangeWhere({ from, to });
  log('listObservations: projects=%o', projectIds);
  const stream: StreamFilter = {
    ...(subject === undefined ? {} : { subject }),
    ...(name === undefined ? {} : { name }),
    ...(observer === undefined ? {} : { observerIdentity: observer }),
  };
  return paginatedList({
    limit: args.limit,
    cursor: args.cursor,
    filters: { projectIds, subject, name, revision, observer, from, to },
    where: {
      ...projectScopeWhere({ projectIds }),
      ...(revision === undefined ? {} : { revision }),
      ...(recordedAt ? { recordedAt } : {}),
    },
    order: [['recordedAt', 'DESC']],
    model: db.Observation,
    query: ({ where, limit, order }) => {
      return db.Observation.findAll({
        where,
        include: buildIncludes({ stream, projectIds }),
        order,
        limit,
      });
    },
    map: mapObservation,
  });
};
