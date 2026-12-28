import { createHash, randomBytes } from 'node:crypto';

import {
  canonicalJson,
  commit,
  commitObservation,
  commitPrincipal,
  type Observation,
} from '@naturali/control';
import {
  generatePublicId,
  PUBLIC_ID_PREFIXES,
} from '@naturali/engine-postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import { lockForTransaction } from './advisoryLocks';
import { isLockNotAvailable, LOCK_RETRY_MS } from './databaseErrorCode';
import { databaseNow } from './databaseTime';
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
import { writeInProject } from './projectHold';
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
  const { observer, content, salt } = args;
  const value = { principal: observer, type: 'observation', input: content };
  return commit({ value, salt });
};

/** What the key already recorded, or null. */
const replayOf = async (args: Within): Promise<ObservationRow | null> => {
  const { idempotencyKey, projectId, observer, transaction } = args;
  if (idempotencyKey === undefined) return null;
  const row = await findObservation({
    where: { projectId, observerIdentity: observer.identity, idempotencyKey },
    transaction,
  });
  if (!row?.valueSalt) return null;
  const salt = Buffer.from(row.valueSalt, 'hex');
  if (digestOf({ ...args, salt }) !== row.requestDigest) {
    throw idempotencyKeyReused({ idempotencyKey, claimedBy: 'observation' });
  }
  return row;
};

/**
 * Looked up first: an insert that conflicts still spends an id. Held, so that a
 * purge under way ends first and what it erased is not found.
 */
const streamOf = async (args: Within): Promise<StreamRow> => {
  const { projectId, observer, content, transaction } = args;
  const reading = {
    projectId,
    subject: content.subject,
    name: content.name,
    observerIdentity: observer.identity,
  };
  return (
    (await db.ObservationStream.findOne({
      where: reading,
      lock: transaction.LOCK.NO_KEY_UPDATE,
      transaction,
    })) ?? (await db.ObservationStream.create(reading, { transaction }))
  );
};

/**
 * What orders the next observation: neither a reading taken back nor what took
 * it back. It reads from the end only by `withdraws_id`, the column that joins:
 * by another one there is no anti-join, and the whole stream is read.
 */
const lastStanding = async (args: {
  stream: StreamRow;
  transaction: Transaction;
}): Promise<ObservationRow | null> => {
  const { stream, transaction } = args;
  return db.Observation.findOne({
    where: {
      streamId: stream.id,
      withdrawsId: null,
      '$withdrawnBy.withdraws_id$': null,
    },
    include: [{ model: db.Observation, as: 'withdrawnBy', attributes: [] }],
    order: [['streamSeq', 'DESC']],
    transaction,
  });
};

/**
 * When it was measured: not after it arrived, nor before the last. The order is
 * of what the observer says, so our clock going back refuses no reading.
 */
const measuredAt = (args: {
  content: ObservationContent;
  last: ObservationRow | null;
  now: Date;
}): Date => {
  const { last, now } = args;
  const said = Date.parse(args.content.observed_at);
  if (said > now.getTime() + CLOCK_TOLERANCE_MS) {
    throw new DomainError(
      'OBSERVATION_FUTURE',
      'observed_at is after the time it reached the server.',
      { now: now.toISOString() }
    );
  }
  const previous = last ? last.observedAt.getTime() : -Infinity;
  if (last && said < previous) {
    throw new DomainError(
      'OBSERVATION_OUT_OF_ORDER',
      'A later reading of this subject and name is recorded, and not withdrawn.',
      {
        last_observation_id: last.publicId,
        last_observed_at: last.observedAt.toISOString(),
      }
    );
  }
  return new Date(Math.max(previous, Math.min(said, now.getTime())));
};

/** The id of the reading a withdrawal names: the last that stands. */
const withdrawnId = async (
  args: Within & { last: ObservationRow | null }
): Promise<string | null> => {
  const { content, last, projectId, observer, transaction } = args;
  const { withdraws } = content;
  if (withdraws === null) return null;
  if (last?.publicId === withdraws) return last.id;
  const named = await db.Observation.findOne({
    where: { projectId, publicId: withdraws },
    transaction,
  });
  if (named?.observerIdentity && named.observerIdentity !== observer.identity) {
    throw new DomainError(
      'OBSERVATION_WITHDRAW_FORBIDDEN',
      `Observation '${withdraws}' was made by another observer.`
    );
  }
  throw new DomainError(
    'OBSERVATION_WITHDRAW_INVALID',
    `Observation '${withdraws}' is not your last reading of this subject and name that stands.`
  );
};

const insert = async (
  args: Within & {
    stream: StreamRow;
    withdrawsId: string | null;
    observedAt: Date;
    now: Date;
  }
): Promise<ObservationRow> => {
  const { stream, content, observer, withdrawsId, transaction } = args;
  const { observedAt, now } = args;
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
      valueCommitment: commitObservation({
        body: {
          ...content,
          observation_id: publicId,
          stream_id: stream.publicId,
          stream_seq: streamSeq,
          observed_at: observedAt.toISOString(),
          recorded_at: now.toISOString(),
        },
        salt: valueSalt,
      }),
      observedAt,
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

/** Each wait holds a connection, and enough of them would leave a stop none. */
const STREAM_WAIT = '250ms';

const busy = (): DomainError => {
  return new DomainError(
    'OBSERVATION_BUSY',
    'Another observation of the stream is being recorded.',
    { retry_after_ms: LOCK_RETRY_MS }
  );
};

type Recorded = { observation: MappedObservation; created: boolean };

const attempt = (args: Write): Promise<Recorded> => {
  const write = async (transaction: Transaction): Promise<Recorded> => {
    const within = { ...args, transaction };
    await lockStream(within);
    const replayed = await replayOf(within);
    if (replayed) {
      return { observation: mapObservation(replayed), created: false };
    }
    const stream = await streamOf(within);
    const last = await lastStanding({ stream, transaction });
    const now = await databaseNow(transaction);
    const observedAt = measuredAt({ content: args.content, last, now });
    const withdrawsId = await withdrawnId({ ...within, last });
    const row = await insert({
      ...within,
      stream,
      withdrawsId,
      observedAt,
      now,
    });
    await announce({ row, transaction });
    log(
      'recordObservation: recorded id=%s seq=%d',
      row.publicId,
      row.streamSeq
    );
    return { observation: mapObservation(row), created: true };
  };
  return writeInProject({ ...args, lockWait: STREAM_WAIT, write });
};

export const recordObservation = async (args: Write): Promise<Recorded> => {
  log('recordObservation: projectId=%d', args.projectId);
  try {
    return await attempt(args).catch((error) => {
      // The key was taken meanwhile in another stream, which this one never locks.
      if (!isUniqueViolationOf({ error, index: IDEMPOTENCY_INDEX }))
        throw error;
      return attempt(args);
    });
  } catch (error) {
    if (isLockNotAvailable(error)) throw busy();
    throw error;
  }
};
