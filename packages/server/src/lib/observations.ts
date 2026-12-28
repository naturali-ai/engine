import type { Observation, StoredObservation } from '@naturali/control';
import createDebug from 'debug';

import { db } from '../db';
import { notFound } from '../errors';
import type { Transaction } from './dbTransaction';
import { orderedHasMany } from './modelIncludes';
import {
  type ListOrderItem,
  type ListWhere,
  type Page,
  paginatedList,
} from './pagination';
import { servedPrincipal } from './principals';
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
  const isErased = row.contentRedactedAt !== null;
  return {
    id: row.publicId,
    srn: rowSrn({ type: 'observation', row }),
    project_id: row.project.publicId,
    stream_id: row.stream.publicId,
    stream_seq: row.streamSeq,
    subject: isErased ? null : row.stream.subject,
    name: row.stream.name,
    revision: row.revision,
    value: row.value,
    observed_at: row.observedAt,
    recorded_at: row.recordedAt,
    valid_until: row.validUntil,
    causation: row.causation,
    withdraws: row.withdraws?.publicId ?? null,
    withdrawn_by: row.withdrawnBy?.publicId ?? null,
    observer: isErased
      ? null
      : {
          type: row.observerType,
          id: row.observerId,
          kind: row.observerKind,
          identity: row.observerIdentity,
        },
    value_commitment: row.valueCommitment,
    content_redacted_at: row.contentRedactedAt,
    ...servedPrincipal({
      row,
      prefix: 'contentRedactedBy',
      wire: 'content_redacted_by_',
    }),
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

/** Those of the ids, each with what its digests commit to, unless erased. */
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
      if (reading.content_redacted_at) {
        return [observation_id, { observation_id }];
      }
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

const idOf = ({ id }: { id: string }): string => {
  return id;
};

/** Past this many, reading each apart costs more than the project in order. */
const MAX_STREAMS_APART = 64;

/**
 * The ids a page of these streams is among: the first `limit` of each, as no
 * index orders the readings of several. `null` for too many streams.
 */
const firstOfEach = async (args: {
  streams: ListWhere;
  where: ListWhere | undefined;
  order: ListOrderItem[];
  limit: number;
}): Promise<string[] | null> => {
  const { streams, ...page } = args;
  const attributes = ['id'];
  const found = await db.ObservationStream.findAll({
    where: streams,
    attributes,
    limit: MAX_STREAMS_APART + 1,
  });
  if (found.length > MAX_STREAMS_APART) return null;
  const read = await db.ObservationStream.findAll({
    where: { id: found.map(idOf) },
    attributes,
    include: [
      {
        ...orderedHasMany({
          model: db.Observation,
          as: 'observations',
          attributes: ['id', 'streamId'],
        }),
        ...page,
      },
    ],
  });
  return read.flatMap(({ observations }) => {
    return observations.map(idOf);
  });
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
  const { limit, cursor, ...filters } = args;
  const { projectIds, subject, name, revision, observer, from, to } = filters;
  const recordedAt = timeRangeWhere({ from, to });
  log('listObservations: projects=%o', projectIds);
  const stream: StreamFilter = {
    ...(subject === undefined ? {} : { subject }),
    ...(name === undefined ? {} : { name }),
    ...(observer === undefined ? {} : { observerIdentity: observer }),
  };
  // Apart from `where`: with both, the planner may walk the project, not the stream.
  const inProjects = projectScopeWhere({ projectIds });
  return paginatedList({
    limit,
    cursor,
    filters,
    where: {
      ...(revision === undefined ? {} : { revision }),
      ...(recordedAt ? { recordedAt } : {}),
    },
    order: [['recordedAt', 'DESC']],
    model: db.Observation,
    query: async ({ where, limit, order }) => {
      const streams = { ...stream, ...inProjects };
      const ids =
        Object.keys(stream).length > 0
          ? await firstOfEach({ streams, where, limit, order })
          : null;
      return db.Observation.findAll({
        ...(ids
          ? { where: { id: ids }, include: buildIncludes() }
          : {
              where: { ...where, ...inProjects },
              include: buildIncludes({ stream, projectIds }),
            }),
        order,
        limit,
      });
    },
    map: mapObservation,
  });
};
