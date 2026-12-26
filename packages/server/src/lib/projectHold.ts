import { db } from '../db';
import { notFound } from '../errors';
import { tryShareForTransaction } from './advisoryLocks';
import type { Transaction } from './dbTransaction';

export type ProjectRef = { projectId: number; projectPublicId: string };

/** Longer than any pause between two statements of a client that is there. */
const SILENCE_LIMIT = '30s';

/**
 * A write that holds off its project's deletion, or is refused by one under way:
 * waiting would keep a connection for as long. A silent client holds no lock.
 */
export const writeInProject = async <T>(
  args: ProjectRef & {
    /** For each lock it waits for. Left out, the wait has no end. */
    lockWait?: string;
    write: (transaction: Transaction) => Promise<T>;
  }
): Promise<T> => {
  const { projectId, projectPublicId, lockWait, write } = args;
  return db.sequelize.transaction(async (transaction) => {
    const held = await tryShareForTransaction({
      sequelize: db.sequelize,
      transaction,
      namespace: 'projectDeletion',
      id: projectId,
      settings: {
        idle_in_transaction_session_timeout: SILENCE_LIMIT,
        ...(lockWait && { lock_timeout: lockWait }),
      },
    });
    if (!held) throw notFound({ noun: 'Project', id: projectPublicId });
    return write(transaction);
  });
};
