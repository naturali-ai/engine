/**
 * The one way a session is taken for a turn: its row's busy mark, and this
 * process's hold on the turn it runs, decided together under the row's lock.
 */
import createDebug from 'debug';

import { db } from '../db';
import { DomainError, notFound } from '../errors';
import type { Transaction } from './dbTransaction';
import {
  isSessionBusy,
  releaseDeadMark,
  runsRecordedTurn,
  UNRECORDED_MS,
} from './sessionBusy';
import { emitSessionEvent } from './sessionEvents';
import { isUniqueViolation } from './uniqueViolation';

const log = createDebug('naturali-engine:session-turn-mark');

type Session = InstanceType<(typeof db)['Session']>;

type Hold = { controller: AbortController; idempotencyKey: string | null };

// Key: `${agentId}#${sessionId}`: the turn this process runs in each session.
const holds = new Map<string, Hold>();

/** Aborts the turn this process runs in the session, if it runs one. */
export const abortSessionGeneration = (sessionKey: string) => {
  holds.get(sessionKey)?.controller.abort();
  holds.delete(sessionKey);
};

/** The key a turn carries already started one, recorded or about to be. */
class SessionTurnClaimed extends Error {}

export const isSessionTurnClaimed = (error: unknown): boolean => {
  return error instanceof SessionTurnClaimed;
};

/**
 * Whether `key` already started a turn in the session. One marked and not
 * recorded is live while this process holds it, or until no process could
 * still be about to record it.
 */
const isKeyTaken = async (args: {
  session: Session;
  key: string;
  held: Hold | undefined;
  transaction: Transaction;
}): Promise<boolean> => {
  const { held, key, session, transaction } = args;
  if (held?.idempotencyKey === key) return true;
  if (session.generatingAt && session.generatingIdempotencyKey === key) {
    const markedFor = Date.now() - session.generatingAt.getTime();
    if (markedFor < UNRECORDED_MS) return true;
  }
  const recorded = await db.Generation.count({
    where: { sessionId: session.id, sessionIdempotencyKey: key },
    transaction,
  });
  return recorded > 0;
};

/**
 * Cancels the turn this process runs in the session, or refuses while another
 * process runs one. A repeat of the turn in flight is told apart first, so it
 * never cancels it.
 */
const admitTurn = async (args: {
  session: Session;
  sessionKey: string;
  key: string | null;
  transaction: Transaction;
}): Promise<void> => {
  const { key, session, sessionKey, transaction } = args;
  const held = holds.get(sessionKey);
  if (key && (await isKeyTaken({ session, key, held, transaction }))) {
    throw new SessionTurnClaimed();
  }
  if (held) {
    abortSessionGeneration(sessionKey);
    return;
  }
  // The key's own mark, left dead, is taken over unless a turn runs behind it.
  const isBusy =
    key && session.generatingAt && session.generatingIdempotencyKey === key
      ? runsRecordedTurn
      : isSessionBusy;
  if (await isBusy(session, transaction)) {
    throw new DomainError(
      'GENERATION_ALREADY_IN_PROGRESS',
      'Generation already in progress'
    );
  }
};

type SessionTurnHold = {
  signal: AbortSignal;
  /** Drops this process's hold on the turn. */
  forget: () => void;
  /** Also frees the session, given what the turn threw, if it did. */
  end: (error?: unknown) => Promise<void>;
};

/** Marks the session busy with a turn about to start, and announces it. */
export const takeSessionTurn = async (args: {
  session: { id?: unknown; publicId: string; projectId: number };
  agentId: number;
  idempotencyKey: string | undefined;
}): Promise<SessionTurnHold> => {
  const id = args.session.id as number;
  const sessionKey = `${args.agentId}#${args.session.publicId}`;
  const key = args.idempotencyKey ?? null;
  log('takeSessionTurn: session=%s key=%s', args.session.publicId, key);

  const controller = new AbortController();
  const markedAt = new Date();
  const forget = () => {
    if (holds.get(sessionKey)?.controller === controller) {
      holds.delete(sessionKey);
    }
  };

  try {
    await db.sequelize.transaction(async (transaction) => {
      const session = await db.Session.findByPk(id, {
        lock: transaction.LOCK.UPDATE,
        transaction,
      });
      if (!session) {
        throw notFound({ noun: 'Session', id: args.session.publicId });
      }
      await admitTurn({ session, sessionKey, key, transaction });
      // Before the commit: the next request in line reads it on taking the lock.
      holds.set(sessionKey, { controller, idempotencyKey: key });
      markedAt.setTime(Date.now());
      await session.update(
        { generatingAt: markedAt, generatingIdempotencyKey: key },
        { transaction }
      );
      await emitSessionEvent({
        type: 'sessions.generation_started',
        session: args.session,
        transaction,
      });
    });
  } catch (error) {
    forget();
    throw error;
  }

  return {
    signal: controller.signal,
    forget,
    end: async (error) => {
      if (isUniqueViolation(error)) {
        // Another process recorded the key's turn and may still run it.
        await releaseDeadMark({
          session: { id, generatingAt: markedAt },
          olderThanMs: 0,
        });
      } else if (!controller.signal.aborted) {
        await db.Session.update({ generatingAt: null }, { where: { id } });
      }
      forget();
    },
  };
};
