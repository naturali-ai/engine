import { randomBytes } from 'node:crypto';

import {
  authorize,
  eventProblems,
  inputQueries,
  type JsonObject,
  type JsonValue,
  type Kind,
  type Memory,
  requestDigest,
  type Salts,
  type Sender,
  step,
  type StepResult,
  type Supervision,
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
import { readInputs } from './supervisionInputs';
import { supervisionNotFound, type SupervisionRow } from './supervisions';
import { throwValidationProblems } from './validationProblems';

/**
 * The one writer of records. It holds the supervision from the first check to
 * the record, and decides by what it reads under that lock.
 */

const log = createDebug('naturali-engine:supervisions');

type RecordRow = InstanceType<(typeof db)['SupervisionRecord']>;

type Submission = {
  /** From `loadSupervision`: what may have changed since is read again. */
  supervision: SupervisionRow;
  event: {
    /** `null` for the clock. */
    id: string | null;
    type: string;
    input: JsonValue;
    cause: JsonValue;
    principal: Sender;
  };
  /** The generation the sender decided on; `null` when the host itself sends. */
  expectedGeneration: number | null;
};
type Within = Submission & { transaction: Transaction };

/** The host waits its turn for this long. Anyone else is told to come back. */
const HOST_WAIT = '1s';
const RETRY_AFTER_MS = 50;

/** Postgres' `lock_not_available`. */
const LOCK_NOT_AVAILABLE = '55P03';

const SALTS = [
  'event_id',
  'request',
  'input',
  'principal',
  'action',
  'memory',
] as const satisfies (keyof Salts)[];

export const mapRecord = (row: RecordRow) => {
  return {
    generation: row.generation,
    event: {
      id: row.eventId,
      input: row.input as JsonValue,
      principal: row.principal as Sender,
    },
    action: row.action as JsonObject | null,
    memory: row.memory as Memory,
    record: row.record as SupervisionRecord,
  };
};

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

const assertAccepted = (
  args: Submission & { current: SupervisionRow }
): void => {
  const { supervision, event, expectedGeneration, current } = args;
  if (current.closedAt) {
    throw new DomainError('SUPERVISION_CLOSED', 'The supervision is closed.');
  }
  if (expectedGeneration === null) return;
  const { type, principal } = event;
  const kind = supervision.kind.content as Kind;
  const config = current.config as JsonObject;
  if (authorize({ kind, config, type, principal }) === 'forbidden') {
    throw new DomainError(
      'SUPERVISION_ROLE_FORBIDDEN',
      `The config gives you no role that sends '${type}'.`
    );
  }
  const { generation, changedGeneration } = current;
  if (
    expectedGeneration < changedGeneration ||
    expectedGeneration > generation
  ) {
    throw new DomainError(
      'SUPERVISION_STALE',
      'The supervision changed after the generation you decided on.',
      { generation }
    );
  }
  if (type === 'close' && (current.memory as Memory).open_action !== 0) {
    throw new DomainError(
      'SUPERVISION_INTERVENTION_OPEN',
      'An action is still open: confirm or settle it before closing.'
    );
  }
};

/** The supervision as the core reads it. */
const stateOf = async (args: {
  supervision: SupervisionRow;
  current: SupervisionRow;
  transaction: Transaction;
}): Promise<Supervision> => {
  const { current, transaction } = args;
  const { lastActionGeneration, lastSettleGeneration } = current;
  const generations = [lastActionGeneration, lastSettleGeneration];
  const rows = await db.SupervisionRecord.findAll({
    where: {
      supervisionId: current.id,
      generation: generations.filter((generation) => {
        return generation !== null;
      }),
    },
    attributes: ['generation', 'record'],
    transaction,
  });
  const [last_action, last_settle] = generations.map((generation) => {
    const row = rows.find((each) => {
      return each.generation === generation;
    });
    if (!row) return null;
    const { evaluated_at, seen } = row.record as SupervisionRecord;
    return { generation: row.generation, evaluated_at, seen };
  });
  return {
    supervision_id: current.publicId,
    created_at: current.createdAt.toISOString(),
    kind_digest: args.supervision.kind.digest,
    config: current.config as JsonObject,
    config_digest: current.configDigest,
    generation: current.generation,
    head: current.head,
    memory: current.memory as Memory,
    last_action,
    last_settle,
  };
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

const decide = async (
  args: Within & { current: SupervisionRow }
): Promise<{ result: StepResult; salts: Salts }> => {
  const { event, current, transaction } = args;
  const { id: supervisionId, projectId } = current;
  const stop = await readStop({ projectId, transaction });
  if (stop === false) throw busy();
  const kind = args.supervision.kind.content as Kind;
  const supervision = await stateOf(args);
  const now = await timeOf(args);
  const { candidates, seen } = await readInputs({
    supervisionId,
    projectId,
    queries: inputQueries({ kind, supervision, event }),
    transaction,
  });
  const salts = Object.fromEntries(
    SALTS.map((name) => {
      return [name, randomBytes(16)];
    })
  ) as Record<keyof Salts, Buffer>;
  const result = step({
    kind,
    supervision,
    event,
    candidates,
    seen,
    stop,
    now,
    salts,
  });
  return { result, salts };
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

const assertEvent = ({ supervision, event }: Submission): void => {
  const kind = supervision.kind.content as Kind;
  const problems = eventProblems({ kind, ...event });
  if (problems.length === 0) return;
  throwValidationProblems({
    code: 'VALIDATION_FAILED',
    subject: 'Event',
    problems: problems.map(({ at, message }) => {
      return {
        code: 'BAD_VALUE',
        path: `/event${at && `/input${at}`}`,
        message,
      };
    }),
    warnings: null,
  });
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
    const decided = await decide({ ...within, current });
    return write({ ...within, current, ...decided });
  });
};
