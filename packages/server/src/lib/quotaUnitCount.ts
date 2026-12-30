/**
 * What a `units` quota measures: the units reported in its project over its
 * window, or held now for `current`, of its own unit and, at `actor` and
 * `actor_group` scope, of one actor or group.
 */
import { Op } from '@ttoss/postgresdb';

import { db } from '../db';
import { idsLeadingTo } from './actorResolution';
import type { Transaction } from './dbTransaction';
import { countsOutsideGroups, type HeldQuota } from './quotaTerms';
import {
  type QuotaWindow,
  STOCK_QUOTA_WINDOW,
  windowStartsAt,
} from './quotaWindows';

const NARROWED_COLUMN: Record<string, 'actorPublicId' | 'actorGroupPublicId'> =
  { actor: 'actorPublicId', actor_group: 'actorGroupPublicId' };

/** A `units` quota of `current` counts what is held; any other, events. */
export const countsHeldUnits = (quota: { window: string }): boolean => {
  return quota.window === STOCK_QUOTA_WINDOW;
};

/** What an actor holds, under its own id and those of actors joined into it. */
export const heldByActor = async (args: {
  id: string;
  transaction?: Transaction;
}) => {
  return { actorPublicId: { [Op.in]: await idsLeadingTo(args) } };
};

/**
 * Units held now, or counted in the window `now` falls in: an event stays
 * counted there, released or not. `heldBy` is the actor or group whose budget
 * is read, which a `project` quota does not narrow by.
 */
export const usedUnits = async (args: {
  quota: HeldQuota;
  heldBy: string | null;
  now: Date;
  transaction?: Transaction;
}): Promise<number> => {
  const { quota, heldBy, now, transaction } = args;
  const held = countsHeldUnits(quota);
  const column = NARROWED_COLUMN[quota.scope];
  const holder =
    held && column === 'actorPublicId' && heldBy !== null
      ? await heldByActor({ id: heldBy, transaction })
      : column && { [column]: heldBy };
  const window = quota.window as QuotaWindow;
  const total = await db.QuotaUnitReport.sum('quantity', {
    where: {
      projectId: quota.projectId,
      unit: quota.unit,
      ...(held
        ? { releasedAt: null }
        : { createdAt: { [Op.gte]: windowStartsAt({ window, now }) } }),
      ...holder,
      ...(countsOutsideGroups(quota) ? { actorGroupPublicId: null } : {}),
    },
    transaction,
  });
  return Number(total ?? 0);
};
