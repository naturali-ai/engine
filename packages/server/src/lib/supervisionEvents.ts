import {
  dueAt,
  type Kind,
  requestDigest,
  type Salts,
  type StepResult,
  type SupervisionRecord,
} from '@naturali/control';
import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import { readStop } from './actionStops';
import { databaseNow } from './databaseTime';
import type { Transaction } from './dbTransaction';
import { emitResourceEvent } from './eventBus';
import { holdProject } from './projectHold';
import {
  assertAccepted,
  assertEvent,
  decide,
  SALTS,
  type Submission,
} from './supervisionDecision';
import { mapRecord } from './supervisionHistory';
import { supervisionNotFound, type SupervisionRow } from './supervisions';

/**
 * The one writer of records. It holds the supervision from the first check to
 * the record, and decides by what it reads under that lock.
 */

const log = createDebug('naturali-engine:supervisions');

type Within = Submission & { transaction: Transaction };

/** The host waits its turn for this long. Anyone else is told to come back. */
const HOST_WAIT = '1s';
const RETRY_AFTER_MS = 50;

/** Postgres' `lock_not_available`. */
const LOCK_NOT_AVAILABLE = '55P03';

type Answer = { record: ReturnType<typeof mapRecord>; replayed: boolean };

const isByHost = ({ expectedGeneration }: Submission): boolean => {
  return expectedGeneration === null;
};

const busy = (): DomainError => {
  return new DomainError(
    'SUPERVISION_BUSY',
    'Another event of the supervision is being decided.',
    { retry_after_ms: RETRY_AFTER_MS }
  );
};

const isLockNotAvailable = (error: unknown): boolean => {
  return (
    error instanceof Error &&
    'parent' in error &&
    error.parent instanceof Error &&
    'code' in error.parent &&
    error.parent.code === LOCK_NOT_AVAILABLE
  );
};

/** What the event already recorded, or null. */
const replayOf = async (
  args: Submission & { transaction?: Transaction }
): Promise<Answer | null> => {
  const { supervision, event, transaction } = args;
  if (event.id === null) return null;
  const row = await db.SupervisionRecord.findOne({
    where: { supervisionId: supervision.id, eventId: event.id },
    transaction,
  });
  if (!row) return null;
  const { principal, type, input } = event;
  const salt = Buffer.from(row.salts.request, 'hex');
  const { request_digest } = row.record as SupervisionRecord;
  if (requestDigest({ principal, type, input, salt }) !== request_digest) {
    throw new DomainError(
      'SUPERVISION_EVENT_REUSED',
      `The event '${event.id}' is already recorded from a different request.`
    );
  }
  return { record: mapRecord(row), replayed: true };
};

/** The supervision as its last record left it, held until the end. */
const lockSupervision = async (args: Within): Promise<SupervisionRow> => {
  const { supervision, transaction } = args;
  if (isByHost(args)) {
    await db.sequelize.query(`SET LOCAL lock_timeout = '${HOST_WAIT}'`, {
      transaction,
    });
  }
  try {
    const [held] = await db.sequelize.query(
      `SELECT id FROM supervisions WHERE id = :id
          FOR UPDATE ${isByHost(args) ? '' : 'NOWAIT'}`,
      { replacements: { id: supervision.id }, transaction }
    );
    if (held.length === 0) throw supervisionNotFound(supervision.publicId);
  } catch (error) {
    throw isLockNotAvailable(error) ? busy() : error;
  }
  const row = await db.Supervision.findByPk(supervision.id, { transaction });
  return row!;
};

/** Read after every lock, so a wait does not make it old. */
const timeOf = async (args: {
  current: SupervisionRow;
  transaction: Transaction;
}): Promise<string> => {
  const now = await databaseNow(args.transaction);
  const { lastEvaluatedAt } = args.current;
  if (now < lastEvaluatedAt) {
    throw new DomainError(
      'SUPERVISION_CLOCK_REGRESSED',
      'The clock of the database is before the last decision.',
      { last_evaluated_at: lastEvaluatedAt.toISOString() }
    );
  }
  return now.toISOString();
};

/** The active stop, that no other precedes until the end. */
const stopOf = async (args: {
  current: SupervisionRow;
  transaction: Transaction;
}): Promise<{ id: string } | null> => {
  const { current, transaction } = args;
  const { projectId } = current;
  const stop = await readStop({ projectId, transaction });
  if (stop === false) throw busy();
  return stop;
};

/** Until when the action may be done: the state it leads to has a deadline. */
const actionUntil = (
  args: Submission & { result: StepResult }
): string | null => {
  const { action, supervision } = args.result;
  if (action === null) return null;
  const { config, memory } = supervision;
  const kind = args.supervision.kind.content as Kind;
  return dueAt({ kind, config, memory });
};

const write = async (
  args: Within & {
    current: SupervisionRow;
    result: StepResult;
    salts: Salts;
  }
): Promise<Answer> => {
  const { event, current, result, salts, transaction } = args;
  const { record, action, supervision } = result;
  const { generation } = record;
  const row = await db.SupervisionRecord.create(
    {
      supervisionId: current.id,
      projectId: current.projectId,
      generation,
      eventId: event.id,
      record,
      input: event.input,
      principal: event.principal,
      action,
      memory: supervision.memory,
      salts: Object.fromEntries(
        SALTS.map((name) => {
          return [name, Buffer.from(salts[name]).toString('hex')];
        })
      ),
      settles: supervision.last_settle?.generation === generation,
      actionUntil: actionUntil(args),
    },
    { transaction }
  );
  const id = current.publicId;
  const { publicId: projectPublicId } = args.supervision.project;
  await emitResourceEvent({
    transaction,
    type: 'supervisions.decided',
    projectId: current.projectId,
    projectPublicId,
    resourceType: 'supervision',
    resourceId: id,
    data: {
      id,
      project_id: projectPublicId,
      generation,
      digest: record.digest,
      status: record.decision.status,
    },
  });
  return { record: mapRecord(row), replayed: false };
};

/** One event, one record. The same event again answers what it recorded. */
export const submitEvent = async (args: Submission): Promise<Answer> => {
  const { supervision, event } = args;
  log('submitEvent: id=%s type=%s', supervision.publicId, event.type);
  assertEvent(args);
  const replayed = await replayOf(args);
  if (replayed) return replayed;
  return db.sequelize.transaction(async (transaction) => {
    const within = { ...args, transaction };
    await holdProject({
      projectId: supervision.projectId,
      projectPublicId: supervision.project.publicId,
      transaction,
    });
    const current = await lockSupervision(within);
    const recorded = await replayOf(within);
    if (recorded) return recorded;
    assertAccepted({ ...args, current });
    const stop = await stopOf({ current, transaction });
    const now = await timeOf({ current, transaction });
    const decided = await decide({ ...within, current, stop, now });
    return write({ ...within, current, ...decided });
  });
};
