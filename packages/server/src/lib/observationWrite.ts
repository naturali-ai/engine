import { createHash, randomBytes } from 'node:crypto';

import {
  canonicalJson,
  commitPrincipal,
  digestObservation,
  type Observation,
  requestDigest,
} from '@naturali/control';
import {
  generatePublicId,
  PUBLIC_ID_PREFIXES,
} from '@naturali/engine-postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { DomainError, notFound } from '../errors';
import { lockForTransaction, tryShareForTransaction } from './advisoryLocks';
import type { Transaction } from './dbTransaction';
import { emitResourceEvent } from './eventBus';
import { idempotencyKeyReused } from './idempotencyClaim';
import type { ObservationContent } from './observationBody';
import {
  findObservation,
  mapObservation,
  type MappedObservation,
  type ObservationRow,
} from './observations';
import { isUniqueViolationOf } from './uniqueViolation';

/**
 * The one writer of observations. Two writers wait on each other only for one
 * stream, and every check reads what the last writer of the stream committed.
 */

const log = createDebug('naturali-engine:observations');

type Observer = Observation['observer'];
type StreamRow = InstanceType<(typeof db)['ObservationStream']>;

type Write = {
  projectId: number;
  projectPublicId: string;
  observer: Observer;
  content: ObservationContent;
  idempotencyKey: string | undefined;
};
type Within = Write & { transaction: Transaction };

/** A meter may run a little ahead of the database. */
const CLOCK_TOLERANCE_MS = 5000;

const IDEMPOTENCY_INDEX =
  'observations_project_id_observer_idempotency_key_unique';

/**
 * Holds off the project's deletion while it writes. One already under way
 * refuses the write: waiting would keep a pooled connection for as long.
 */
const holdProject = async (args: Within): Promise<void> => {
  const held = await tryShareForTransaction({
    sequelize: db.sequelize,
    transaction: args.transaction,
    namespace: 'projectDeletion',
    id: args.projectId,
  });
  if (!held) throw notFound({ noun: 'Project', id: args.projectPublicId });
};

/** Two streams of one hash wait for each other, and nothing worse. */
const lockStream = async (args: Within): Promise<void> => {
  const { projectId, observer, content } = args;
  const key = [projectId, observer.identity, content.subject, content.name];
  await lockForTransaction({
    sequelize: db.sequelize,
    transaction: args.transaction,
    namespace: 'observationStream',
    id: createHash('sha256').update(canonicalJson(key)).digest().readInt32BE(0),
  });
};

const digestOf = (args: Write & { salt: Uint8Array }): string => {
  return requestDigest({
    principal: args.observer,
    type: 'observation',
    input: args.content,
    salt: args.salt,
  });
};

/** What the key already recorded, or null. */
const replayOf = async (args: Within): Promise<ObservationRow | null> => {
  const { idempotencyKey, projectId, observer, transaction } = args;
  if (idempotencyKey === undefined) return null;
  const row = await findObservation({
    where: { projectId, observerIdentity: observer.identity, idempotencyKey },
    transaction,
  });
  if (!row) return null;
  const salt = Buffer.from(row.valueSalt, 'hex');
  if (digestOf({ ...args, salt }) !== row.requestDigest) {
    throw idempotencyKeyReused({ idempotencyKey, claimedBy: 'observation' });
  }
  return row;
};

/** Looked up first: an insert that conflicts still spends an id. */
const streamOf = async (args: Within): Promise<StreamRow> => {
  const { projectId, observer, content, transaction } = args;
  const reading = {
    projectId,
    subject: content.subject,
    name: content.name,
    observerIdentity: observer.identity,
  };
  return (
    (await db.ObservationStream.findOne({ where: reading, transaction })) ??
    (await db.ObservationStream.create(reading, { transaction }))
  );
};

/** Read once the stream is locked, so a wait does not make a time old. */
const databaseNow = async (transaction: Transaction): Promise<Date> => {
  const [rows] = await db.sequelize.query(
    `SELECT date_trunc('milliseconds', clock_timestamp()) AS now`,
    { transaction }
  );
  return (rows as [{ now: Date }])[0].now;
};

const assertInTime = (args: {
  content: ObservationContent;
  last: ObservationRow | null;
  now: Date;
}): void => {
  const { last, now } = args;
  const observedAt = Date.parse(args.content.observed_at);
  if (observedAt > now.getTime() + CLOCK_TOLERANCE_MS) {
    throw new DomainError(
      'OBSERVATION_FUTURE',
      'observed_at is after the time it reached the server.',
      { now: now.toISOString() }
    );
  }
  if (last && observedAt < last.observedAt.getTime()) {
    throw new DomainError(
      'OBSERVATION_OUT_OF_ORDER',
      'A later reading of this subject and name is already recorded.',
      {
        last_observation_id: last.publicId,
        last_observed_at: last.observedAt.toISOString(),
      }
    );
  }
};

/** The id of the reading a withdrawal names: the last of its stream. */
const withdrawnId = async (
  args: Within & { last: ObservationRow | null }
): Promise<string | null> => {
  const { content, last, projectId, observer, transaction } = args;
  const { withdraws } = content;
  if (withdraws === null) return null;
  if (last?.publicId === withdraws && last.withdrawsId === null) {
    return last.id;
  }
  const named = await db.Observation.findOne({
    where: { projectId, publicId: withdraws },
    transaction,
  });
  if (named && named.observerIdentity !== observer.identity) {
    throw new DomainError(
      'OBSERVATION_WITHDRAW_FORBIDDEN',
      `Observation '${withdraws}' was made by another observer.`
    );
  }
  throw new DomainError(
    'OBSERVATION_WITHDRAW_INVALID',
    `Observation '${withdraws}' is not your last reading of this subject and name.`
  );
};

const insert = async (
  args: Within & { stream: StreamRow; withdrawsId: string | null; now: Date }
): Promise<ObservationRow> => {
  const { stream, content, observer, withdrawsId, now, transaction } = args;
  const publicId = generatePublicId(PUBLIC_ID_PREFIXES.observation);
  const streamSeq = stream.lastSeq + 1;
  const valueSalt = randomBytes(16);
  const observerSalt = randomBytes(16);
  await db.Observation.create(
    {
      publicId,
      projectId: args.projectId,
      streamId: stream.id,
      streamSeq,
      revision: content.revision,
      value: content.value,
      valueSalt: valueSalt.toString('hex'),
      valueCommitment: digestObservation({
        body: {
          ...content,
          observation_id: publicId,
          stream_id: stream.publicId,
          stream_seq: streamSeq,
          recorded_at: now.toISOString(),
        },
        salt: valueSalt,
      }),
      observedAt: new Date(content.observed_at),
      recordedAt: now,
      validUntil: content.valid_until && new Date(content.valid_until),
      causation: content.causation,
      withdrawsId,
      observerType: observer.type,
      observerId: observer.id,
      observerKind: observer.kind,
      observerIdentity: observer.identity,
      observerSalt: observerSalt.toString('hex'),
      observerCommitment: commitPrincipal({
        principal: observer,
        salt: observerSalt,
      }),
      idempotencyKey: args.idempotencyKey,
      requestDigest: digestOf({ ...args, salt: valueSalt }),
    },
    { transaction }
  );
  const row = await findObservation({ where: { publicId }, transaction });
  return row!;
};

const announce = async (args: {
  row: ObservationRow;
  transaction: Transaction;
}): Promise<void> => {
  const { row, transaction } = args;
  const { id, project_id, stream_id, stream_seq, withdraws, value_commitment } =
    mapObservation(row);
  await emitResourceEvent({
    transaction,
    type: 'observations.recorded',
    projectId: row.projectId,
    projectPublicId: project_id,
    resourceType: 'observation',
    resourceId: id,
    data: {
      id,
      project_id,
      stream_id,
      stream_seq,
      withdraws,
      value_commitment,
      observer_commitment: row.observerCommitment,
    },
  });
};

type Recorded = { observation: MappedObservation; created: boolean };

const attempt = (args: Write): Promise<Recorded> => {
  return db.sequelize.transaction(async (transaction) => {
    const within = { ...args, transaction };
    await holdProject(within);
    await lockStream(within);
    const replayed = await replayOf(within);
    if (replayed) {
      return { observation: mapObservation(replayed), created: false };
    }
    const stream = await streamOf(within);
    const last = await db.Observation.findOne({
      where: { streamId: stream.id, streamSeq: stream.lastSeq },
      transaction,
    });
    const now = await databaseNow(transaction);
    assertInTime({ content: args.content, last, now });
    const withdrawsId = await withdrawnId({ ...within, last });
    const row = await insert({ ...within, stream, withdrawsId, now });
    await announce({ row, transaction });
    log(
      'recordObservation: recorded id=%s seq=%d',
      row.publicId,
      row.streamSeq
    );
    return { observation: mapObservation(row), created: true };
  });
};

export const recordObservation = async (args: Write): Promise<Recorded> => {
  log('recordObservation: projectId=%d', args.projectId);
  try {
    return await attempt(args);
  } catch (error) {
    // The key was taken meanwhile in another stream, which this one never locks.
    if (!isUniqueViolationOf({ error, index: IDEMPOTENCY_INDEX })) throw error;
    return attempt(args);
  }
};
