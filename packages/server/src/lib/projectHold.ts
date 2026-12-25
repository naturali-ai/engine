import { db } from '../db';
import { notFound } from '../errors';
import { tryShareForTransaction } from './advisoryLocks';
import type { Transaction } from './dbTransaction';

export type ProjectRef = { projectId: number; projectPublicId: string };

/**
 * Holds off the project's deletion while it writes. One already under way
 * refuses the write: waiting would keep a pooled connection for as long.
 */
export const holdProject = async (
  args: ProjectRef & { transaction: Transaction }
): Promise<void> => {
  const held = await tryShareForTransaction({
    sequelize: db.sequelize,
    transaction: args.transaction,
    namespace: 'projectDeletion',
    id: args.projectId,
  });
  if (!held) throw notFound({ noun: 'Project', id: args.projectPublicId });
};
