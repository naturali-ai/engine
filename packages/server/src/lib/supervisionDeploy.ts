import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

import { CLOSE, type JsonObject, type Sender } from '@naturali/control';
import createDebug from 'debug';

import { DomainError } from '../errors';
import { LOCK_RETRY_MS } from './databaseErrorCode';
import { createSupervision } from './supervisionCreate';
import {
  assertAccepted,
  assertEvent,
  type Submission,
} from './supervisionDecision';
import { submitEvent } from './supervisionEvents';
import { getSupervisionKind } from './supervisionKinds';
import {
  getSupervision,
  loadSupervision,
  type MappedSupervision,
  type SupervisionRow,
} from './supervisions';

/**
 * What declares a kind and a supervision asks of them. Neither is ever changed
 * or deleted: a kind stays published, and a supervision is closed.
 */

const log = createDebug('naturali-engine:supervisions');

/** Another event came first: what it left is read again. */
const OVERTAKEN = [
  'SUPERVISION_BUSY',
  'SUPERVISION_CLOSED',
  'SUPERVISION_STALE',
];

const MAX_ATTEMPTS = 100;

/** The refusal is kept with the deploy, and its `meta` may name a subject. */
export const createDeclaredSupervision = async (
  args: Parameters<typeof createSupervision>[0]
): Promise<MappedSupervision> => {
  try {
    return await createSupervision(args);
  } catch (error) {
    if (!(error instanceof DomainError)) throw error;
    throw new DomainError(error.code, error.message);
  }
};

export const assertKindUnchanged = async (args: {
  id: string;
  content: JsonObject;
}): Promise<void> => {
  const { id, key, version, content } = await getSupervisionKind(args);
  if (isDeepStrictEqual(content, args.content)) return;
  throw new DomainError(
    'KIND_VERSION_EXISTS',
    `'${key}@${version}' is published for good: declare another content as another resource, of another version.`,
    { kind_id: id }
  );
};

export const assertSupervisionUnchanged = async (args: {
  id: string;
  kind: { key: string; version: number };
  config: JsonObject;
}): Promise<void> => {
  const { kind, config } = await getSupervision(args.id);
  const current = { kind: { key: kind.key, version: kind.version }, config };
  const declared = { kind: args.kind, config: args.config };
  if (isDeepStrictEqual(current, declared)) return;
  throw new DomainError(
    'VALIDATION_FAILED',
    'A supervision keeps the kind and the config it was created with: remove this one, and declare another as another resource.'
  );
};

const closing = (args: {
  supervision: SupervisionRow;
  sender: Sender;
}): Submission => {
  const { supervision, sender } = args;
  const id = `formation:${randomUUID()}`;
  return {
    supervision,
    event: { id, type: CLOSE, input: null, cause: null, principal: sender },
    expectedGeneration: supervision.generation,
  };
};

/** What would refuse the sender who closes it now, or null. */
export const closeRefusal = async (args: {
  id: string;
  sender: Sender;
}): Promise<DomainError | null> => {
  const supervision = await loadSupervision(args.id);
  if (supervision.closedAt) return null;
  const { event } = closing({ ...args, supervision });
  try {
    assertEvent({ supervision, event });
    assertAccepted({ supervision, event, current: supervision });
    return null;
  } catch (error) {
    if (error instanceof DomainError) return error;
    throw error;
  }
};

/** Closes it as the sender. One that is closed already is left as it is. */
export const closeSupervision = async (args: {
  id: string;
  sender: Sender;
}): Promise<void> => {
  log('closeSupervision: id=%s', args.id);
  for (let attempt = 1; ; attempt += 1) {
    const supervision = await loadSupervision(args.id);
    if (supervision.closedAt) return;
    try {
      await submitEvent(closing({ ...args, supervision }));
      return;
    } catch (error) {
      const overtaken =
        error instanceof DomainError && OVERTAKEN.includes(error.code);
      if (!overtaken || attempt === MAX_ATTEMPTS) throw error;
    }
    await sleep(LOCK_RETRY_MS);
  }
};
