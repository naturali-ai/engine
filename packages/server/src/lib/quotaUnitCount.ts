/**
 * What a `units` quota measures: the units reported in its project over its
 * window, of its own unit and, at `actor` and `actor_group` scope, of one
 * actor or group.
 */
import { Op } from '@ttoss/postgresdb';

import { db } from '../db';
import type { Transaction } from './dbTransaction';
import { countsOutsideGroups, type HeldQuota } from './quotaTerms';
import { type QuotaWindow, windowStartsAt } from './quotaWindows';

const NARROWED_COLUMN: Record<string, 'actorPublicId' | 'actorGroupPublicId'> =
  { actor: 'actorPublicId', actor_group: 'actorGroupPublicId' };

/**
 * Units counted in the window `now` falls in. `heldBy` is the actor or group
 * whose budget is read, which a `project` quota does not narrow by.
 */
export const usedUnits = async (args: {
  quota: HeldQuota;
  heldBy: string | null;
  now: Date;
  transaction?: Transaction;
}): Promise<number> => {
  const { quota, heldBy, now } = args;
  const window = quota.window as QuotaWindow;
  const column = NARROWED_COLUMN[quota.scope];
  const total = await db.QuotaUnitReport.sum('quantity', {
    where: {
      projectId: quota.projectId,
      unit: quota.unit,
      createdAt: { [Op.gte]: windowStartsAt({ window, now }) },
      ...(column ? { [column]: heldBy } : {}),
      ...(countsOutsideGroups(quota) ? { actorGroupPublicId: null } : {}),
    },
    transaction: args.transaction,
  });
  return Number(total ?? 0);
};
