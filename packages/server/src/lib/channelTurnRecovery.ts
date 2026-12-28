import { db } from '../db';
import { waitUntil } from './conversationTurnRecovery';
import { releaseDeadMark, UNRECORDED_MS } from './sessionBusy';

/**
 * Waits for the turn another starter runs in the session. The conversation's
 * own turns come one at a time, so a mark with no turn behind it is an API
 * caller's about to be recorded, or a dead worker's.
 */
export const waitForIdleSession = (sessionDbId: number): Promise<void> => {
  return waitUntil({
    holds: async () => {
      const session = await db.Session.findByPk(sessionDbId, {
        attributes: ['id', 'generatingAt'],
      });
      return (
        !session || releaseDeadMark({ session, olderThanMs: UNRECORDED_MS })
      );
    },
  });
};
