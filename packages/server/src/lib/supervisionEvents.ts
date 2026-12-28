import {
  CLOCK,
  commit,
  commitPrincipal,
  type Salts,
  type Sender,
  type StepResult,
  type SupervisionRecord,
} from '@naturali/control';
import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import { isLockNotAvailable, LOCK_RETRY_MS } from './databaseErrorCode';
import type { Transaction } from './dbTransaction';
import { emitResourceEvent } from './eventBus';
import { writeInProject } from './projectHold';
import {
  assertAccepted,
  assertEvent,
  decide,
  type Submission,
  timeOf,
} from './supervisionDecision';
import { causeOf } from './supervisionDue';
import { mapRecord } from './supervisionHistory';
import { type Hold, readStop } from './supervisionHolds';
import { supervisionNotFound, type SupervisionRow } from './supervisions';

/**
 * The one writer of records. It holds the supervision from the first check to
 * the record, and decides by what it reads under that lock.
 */

const log = createDebug('naturali-engine:supervisions');

type Within = Pick<Submission, 'supervision' | 'event'> & {
  transaction: Transaction;
};

/** The clock waits its turn for this long. Anyone else is told to come back. */
const CLOCK_WAIT = '1s';

/** A supervision nobody else decides until the transaction ends. */
type Held = { current: SupervisionRow; transaction: Transaction };

type Answer = { record: ReturnType<typeof mapRecord>; replayed: boolean };

const HOST: Sender = {
  type: 'system',
  id: 'supervision_clock',
  kind: 'service',
  identity: 'system:supervision_clock',
  acts_for: null,
};

const busy = (): DomainError => {
  return new DomainError(
    'SUPERVISION_BUSY',
    'Another event of the supervision is being decided, or a stop or a pause is being made.',
    { retry_after_ms: LOCK_RETRY_MS }
  );
};

/** Whether the record is of this very request, by the salts it was made with. */
const isOf = (args: {
  row: InstanceType<(typeof db)['SupervisionRecord']>;
  salts: Record<string, string>;
  event: Submission['event'];
}): boolean => {
  const { row, salts, event } = args;
  const { event: recorded, principal } = row.record as SupervisionRecord;
  const saltOf = (name: keyof Salts) => {
    return Buffer.from(salts[name], 'hex');
  };
  const sent = commit({ value: event.input, salt: saltOf('input') });
  const sender = commitPrincipal({
    principal: event.principal,
    salt: saltOf('principal'),
  });
  return (
    recorded.type === event.type &&
    recorded.input_commitment === sent &&
    principal.kind === event.principal.kind &&
    principal.commitment === sender
  );
};

/** What the event already recorded, or null. */
const replayOf = async (
  args: Omit<Within, 'transaction'> & { transaction?: Transaction }
): Promise<Answer | null> => {
  const { supervision, event, transaction } = args;
  if (event.id === null) return null;
  const row = await db.SupervisionRecord.findOne({
    where: { supervisionId: supervision.id, eventId: event.id },
    transaction,
  });
  if (!row?.salts) return null;
  if (!isOf({ row, salts: row.salts, event })) {
    throw new DomainError(
      'SUPERVISION_EVENT_REUSED',
      `The event '${event.id}' is already recorded from a different request.`
    );
  }
  return { record: mapRecord(row), replayed: true };
};

/** The supervision as its last record left it, held until the end. */
const lockSupervision = async (args: {
  supervision: SupervisionRow;
  orWait: boolean;
  transaction: Transaction;
}): Promise<SupervisionRow> => {
  const { supervision, orWait, transaction } = args;
  try {
    const [held] = await db.sequelize.query(
      `SELECT id FROM supervisions WHERE id = :id
          FOR UPDATE ${orWait ? '' : 'NOWAIT'}`,
      { replacements: { id: supervision.id }, transaction }
    );
    if (held.length === 0) throw supervisionNotFound(supervision.publicId);
  } catch (error) {
    throw isLockNotAvailable(error) ? busy() : error;
  }
  const row = await db.Supervision.findByPk(supervision.id, { transaction });
  return row!;
};

/** What holds, where whoever stops or pauses waits for the end. */
const holdOf = async (args: Held): Promise<Hold> => {
  const { current, transaction } = args;
  const { projectId } = current;
  const hold = await readStop({ projectId, transaction });
  if (hold === false) throw busy();
  return hold;
};

/**
 * Whether the record after `generation` is erased: they go from the first on,
 * and what this event recorded may be among them, unknown by its id.
 */
const isErasedAfter = async (
  args: Held & { generation: number }
): Promise<boolean> => {
  const { current, generation, transaction } = args;
  if (generation >= current.generation) return false;
  const next = await db.SupervisionRecord.findOne({
    where: { supervisionId: current.id, generation: generation + 1 },
    attributes: ['contentRedactedAt'],
    transaction,
  });
  return next?.contentRedactedAt !== null;
};

/** Whether what the sender decided on is still so. */
const assertCurrent = async (
  args: Pick<Submission, 'expectedGeneration'> & Held
): Promise<void> => {
  const { expectedGeneration, current } = args;
  const { generation, changedGeneration } = current;
  if (
    expectedGeneration < changedGeneration ||
    expectedGeneration > generation ||
    (await isErasedAfter({ ...args, generation: expectedGeneration }))
  ) {
    throw new DomainError(
      'SUPERVISION_STALE',
      'The supervision changed after the generation you decided on.',
      { generation }
    );
  }
};

const write = async (
  args: Within & {
    current: SupervisionRow;
    stops: number;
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
        Object.entries(salts).map(([name, salt]) => {
          return [name, Buffer.from(salt).toString('hex')];
        })
      ),
      stopsSeen: args.stops,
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

/** One turn on the supervision: nobody else decides it until the end. */
const inTurn = async <T>(args: {
  supervision: SupervisionRow;
  orWait: boolean;
  turn: (held: Held) => Promise<T>;
}): Promise<T> => {
  const { supervision, orWait, turn } = args;
  const { projectId, project } = supervision;
  return writeInProject({
    projectId,
    projectPublicId: project.publicId,
    ...(orWait && { lockWait: CLOCK_WAIT }),
    write: async (transaction) => {
      const current = await lockSupervision({ ...args, transaction });
      return turn({ current, transaction });
    },
  });
};

/** One event, one record. The same event again answers what it recorded. */
export const submitEvent = async (args: Submission): Promise<Answer> => {
  const { supervision, event } = args;
  log('submitEvent: id=%s type=%s', supervision.publicId, event.type);
  assertEvent(args);
  const replayed = await replayOf(args);
  if (replayed) return replayed;
  const turn = async (held: Held): Promise<Answer> => {
    const { current, transaction } = held;
    const within = { ...args, transaction };
    const recorded = await replayOf(within);
    if (recorded) return recorded;
    assertAccepted({ ...args, current });
    await assertCurrent({ ...args, ...held });
    const { stop, stops } = await holdOf({ current, transaction });
    const now = (await timeOf({ current, transaction })).toISOString();
    const decided = await decide({ ...within, current, stop, now });
    return write({ ...within, current, stops, ...decided });
  };
  return inTurn({ supervision, orWait: false, turn });
};

/**
 * Sends the clock if the supervision is due once its turn comes, or answers
 * null: what made it due may be decided already.
 */
export const wakeSupervision = async (args: {
  supervision: SupervisionRow;
}): Promise<Answer | null> => {
  const { supervision } = args;
  const { publicId: id } = supervision;
  const turn = async (held: Held): Promise<Answer | null> => {
    const { current, transaction } = held;
    if (current.closedAt) return null;
    const { stop, stops } = await holdOf({ current, transaction });
    const time = await timeOf({ current, transaction });
    const cause = await causeOf({ current, stop, now: time, transaction });
    if (cause === null) return null;
    log('wakeSupervision: id=%s generation=%d', id, current.generation);
    const said = { id: null, type: CLOCK, input: null };
    const event = { ...said, cause, principal: HOST };
    const within = { supervision, event, transaction };
    const now = time.toISOString();
    const decided = await decide({ ...within, current, stop, now });
    return write({ ...within, current, stops, ...decided });
  };
  return inTurn({ supervision, orWait: true, turn });
};
