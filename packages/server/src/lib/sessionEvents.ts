import createDebug from 'debug';

import type { Transaction } from './dbTransaction';
import type { NaturaliEngineEventTypeFor } from './naturaliEngineEvents';
import { emitLoadedRecordEvent } from './recordEvents';
import { type SessionRow, sessions } from './sessionAccessor';
import { mapSession } from './sessionMapper';
import { rollUpUsageTotals } from './usageAggregate';

const log = createDebug('naturali-engine:sessions');

/**
 * The session as `GET` answers it: the record plus what its own turns cost. A
 * fork is a session of its own, so it starts at zero rather than inheriting
 * what the history it copied cost.
 */
export const readSessionRecord = async (
  session: SessionRow,
  options?: { transaction?: Transaction }
) => {
  const usage = await rollUpUsageTotals(
    {
      projectId: session.projectId,
      from: null,
      to: null,
      sessionId: session.id,
    },
    options
  );
  return mapSession(session, usage);
};

/** Emits a session event carrying the session as `GET` answers it. */
export const emitSessionEvent = (args: {
  type: NaturaliEngineEventTypeFor<'session'>;
  session: { id?: unknown; publicId: string; projectId: number };
  transaction: Transaction;
}): Promise<void> => {
  log('emitSessionEvent: type=%s id=%s', args.type, args.session.publicId);
  return emitLoadedRecordEvent({
    transaction: args.transaction,
    type: args.type,
    projectId: args.session.projectId,
    resourceType: 'session',
    resourceId: args.session.publicId,
    load: async ({ transaction }) => {
      return readSessionRecord(
        await sessions.reload(args.session, { transaction }),
        { transaction }
      );
    },
    place: (record) => {
      return { parentId: record.agent_id };
    },
  });
};
