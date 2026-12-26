import { db } from '../db';
import { notFound } from '../errors';
import { lockForTransaction, tryShareForTransaction } from './advisoryLocks';
import type { Transaction } from './dbTransaction';

export type ProjectRef = { projectId: number; projectPublicId: string };

/**
 * The first is longer than any pause of a client that is there. A statement or
 * an answer cut in half by the network is no pause: the others end those.
 *
 * deferred: a process frozen while it sends more than its system takes at once,
 * some 85 KB, holds its locks as long. `transaction_timeout`, of PostgreSQL 17,
 * ends that.
 */
const SILENCE = {
  idle_in_transaction_session_timeout: '30s',
  tcp_keepalives_idle: '30',
  tcp_keepalives_interval: '10',
  tcp_user_timeout: '60s',
};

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
        ...SILENCE,
        ...(lockWait && { lock_timeout: lockWait }),
      },
    });
    if (!held) throw notFound({ noun: 'Project', id: projectPublicId });
    return write(transaction);
  });
};

/**
 * For whoever stops or pauses a project: waits for each decision of a
 * supervision under way, and lets none begin until the transaction ends.
 */
export const lockActions = async (args: {
  projectId: number;
  transaction: Transaction;
}): Promise<void> => {
  const { projectId, transaction } = args;
  await lockForTransaction({
    sequelize: db.sequelize,
    transaction,
    namespace: 'actionStop',
    id: projectId,
  });
};
