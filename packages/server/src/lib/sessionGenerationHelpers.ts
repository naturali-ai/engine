import { db } from '../db';
import { emitSessionEvent } from './sessionEvents';

/** Marks the session busy, and announces the turn about to start. */
export const markGenerationStarted = async (
  session: InstanceType<(typeof db)['Session']>
): Promise<void> => {
  await db.sequelize.transaction(async (transaction) => {
    await session.update({ generatingAt: new Date() }, { transaction });
    await emitSessionEvent({
      type: 'sessions.generation_started',
      session,
      transaction,
    });
  });
};
