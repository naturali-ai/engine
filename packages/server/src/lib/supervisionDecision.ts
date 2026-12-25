import { randomBytes } from 'node:crypto';

import {
  authorize,
  eventProblems,
  inputQueries,
  type JsonObject,
  type JsonValue,
  type Kind,
  type Memory,
  type Salts,
  type Sender,
  step,
  type StepResult,
  type Supervision,
  type SupervisionRecord,
} from '@naturali/control';

import { db } from '../db';
import { DomainError } from '../errors';
import { databaseNow } from './databaseTime';
import type { Transaction } from './dbTransaction';
import { readInputs } from './supervisionInputs';
import type { SupervisionRow } from './supervisions';
import { throwValidationProblems } from './validationProblems';

/**
 * What an event decides, from what the database says inside a transaction. It
 * writes nothing: an event records the answer, and a preview shows it.
 */

export const SALTS = [
  'event_id',
  'request',
  'input',
  'principal',
  'action',
  'memory',
] as const satisfies (keyof Salts)[];

export type Submission = {
  /** From `loadSupervision`: what may have changed since is read again. */
  supervision: SupervisionRow;
  event: {
    /** `null` for the clock, and for what is only previewed. */
    id: string | null;
    type: string;
    input: JsonValue;
    cause: JsonValue;
    principal: Sender;
  };
  /** The generation the sender decided on; `null` when the host itself sends. */
  expectedGeneration: number | null;
};

export const assertEvent = ({ supervision, event }: Submission): void => {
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

/** Whether the supervision takes the event from who sends it. */
export const assertAccepted = (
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

/** Read after every lock, so a wait does not make it old. */
export const timeOf = async (args: {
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

export const decide = async (args: {
  supervision: SupervisionRow;
  event: Submission['event'];
  current: SupervisionRow;
  stop: { id: string } | null;
  now: string;
  transaction: Transaction;
}): Promise<{ result: StepResult; salts: Salts }> => {
  const { event, current, stop, now, transaction } = args;
  const { id: supervisionId, projectId } = current;
  const kind = args.supervision.kind.content as Kind;
  const supervision = await stateOf(args);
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
