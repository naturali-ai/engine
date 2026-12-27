import { Op } from '@ttoss/postgresdb';

import { db } from '../db';
import type { Transaction } from './dbTransaction';

/** How long a session marked busy is taken for running with no turn recorded. */
const GENERATING_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * The longest a turn takes from marking its session busy to recording its
 * generation: a mark older than this with no turn behind it is a dead one.
 */
export const UNRECORDED_MS = 60_000;

type BusyMark = Pick<
  InstanceType<(typeof db)['Session']>,
  'id' | 'generatingAt'
>;

/** Whether a turn recorded in the session waits on the queue or renews its lease. */
export const runsRecordedTurn = async (
  session: BusyMark,
  transaction?: Transaction
): Promise<boolean> => {
  const running = await db.Generation.count({
    where: {
      sessionId: session.id as number,
      status: 'running',
      leaseExpiresAt: { [Op.or]: [null, { [Op.gt]: new Date() }] },
    },
    transaction,
  });
  return running > 0;
};

const markedFor = (session: BusyMark): number => {
  return session.generatingAt
    ? Date.now() - new Date(session.generatingAt).getTime()
    : Infinity;
};

/**
 * Whether a turn runs in the session: it was marked busy a moment ago, or the
 * turn that marked it still renews its lease, however long it has run.
 */
export const isSessionBusy = async (
  session: BusyMark,
  transaction?: Transaction
): Promise<boolean> => {
  if (!session.generatingAt) return false;
  if (markedFor(session) < GENERATING_TIMEOUT_MS) return true;
  return runsRecordedTurn(session, transaction);
};

/**
 * Clears a mark no turn stands behind, once it is `olderThanMs`: its process
 * died before it recorded one. Whether the session is free.
 */
export const releaseDeadMark = async (args: {
  session: BusyMark;
  olderThanMs: number;
}): Promise<boolean> => {
  const { olderThanMs, session } = args;
  if (!session.generatingAt) return true;
  if (markedFor(session) < olderThanMs) return false;
  if (await runsRecordedTurn(session)) return false;
  // Up to the next millisecond: the column holds more digits than a `Date`.
  const next = new Date(new Date(session.generatingAt).getTime() + 1);
  const [released] = await db.Session.update(
    { generatingAt: null },
    {
      where: { id: session.id as number, generatingAt: { [Op.lt]: next } },
    }
  );
  return released > 0;
};
