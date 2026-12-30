/**
 * What a subscriber holds of a unit that quotas of `window: current` cap: a
 * reported unit given back, and the whole set stated from the app's own
 * records. Neither touches a unit a time window counts, whose events stand.
 */
import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import { type CallSubject, resolveEndUserSubject } from './callSubject';
import type { Transaction } from './dbTransaction';
import { idempotencyKeyReused } from './idempotencyClaim';
import { resolveNamedSubject } from './namedSubject';
import { windowedUnitError } from './quotaBreach';
import { clearQuotaFired } from './quotaEvents';
import { countsOutsideGroups } from './quotaTerms';
import { countsHeldUnits, heldByActor } from './quotaUnitCount';
import {
  assertUnitName,
  mapUnitBudget,
  type UnitBudget,
  unitBudgets,
  type UnitHolderRequest,
  unitQuotasOf,
  writeProjectUnits,
} from './quotaUnits';
import { STOCK_QUOTA_WINDOW } from './quotaWindows';

const log = createDebug('naturali-engine:quotas');

type ReportInstance = InstanceType<(typeof db)['QuotaUnitReport']>;

/** Whose unreleased units of one kind, as a `where` of the reports. */
type Held = Record<string, unknown> & { projectId: number; unit: string };

const MAX_HOLDINGS = 10_000;

/** Refuses when a time window counts the unit for whoever holds it. */
const assertNotWindowed = async (args: {
  subject: CallSubject;
  unit: string;
  /** The group the units are of; an actor's plan counts none of those. */
  actorGroupPublicId: string | null;
  now: Date;
  transaction: Transaction;
}): Promise<void> => {
  const windowed = (await unitQuotasOf(args)).find((quota) => {
    if (countsHeldUnits(quota)) return false;
    return !(countsOutsideGroups(quota) && args.actorGroupPublicId !== null);
  });
  if (windowed) throw windowedUnitError(windowed);
};

/**
 * A group's units may each name a member, whose own quota of a time window
 * counts them too.
 */
const assertMembersNotWindowed = async (args: {
  releasing: Held;
  transaction: Transaction;
}): Promise<void> => {
  const { releasing, transaction } = args;
  const { projectId, unit } = releasing;
  const quotas = await db.Quota.findAll({
    where: {
      projectId,
      metric: 'units',
      unit,
      scope: 'actor',
      window: { [Op.ne]: STOCK_QUOTA_WINDOW },
    },
    transaction,
  });
  for (const quota of quotas) {
    const counted = await db.QuotaUnitReport.findOne({
      where: {
        ...releasing,
        actorPublicId: quota.scopeRef ?? { [Op.ne]: null },
      },
      attributes: ['id'],
      transaction,
    });
    if (counted) throw windowedUnitError(quota);
  }
};

/** A quota back within its limit announces its next breach. */
const rearm = async (args: {
  budgets: UnitBudget[];
  transaction: Transaction;
}): Promise<void> => {
  for (const { quota, used, limit } of args.budgets) {
    if (used > limit) continue;
    await clearQuotaFired({ quota, transaction: args.transaction });
  }
};

const NOTHING_RELEASED = {
  released: false,
  unit: null,
  quantity: 0,
  actor_id: null,
  actor_group_id: null,
  released_at: null,
};

const mapRelease = (args: {
  projectPublicId: string;
  idempotencyKey: string;
  report: ReportInstance | null;
}) => {
  const { report } = args;
  const key = {
    project_id: args.projectPublicId,
    idempotency_key: args.idempotencyKey,
  };
  if (!report) return { ...key, ...NOTHING_RELEASED };
  return {
    ...key,
    released: true,
    unit: report.unit,
    quantity: report.quantity,
    actor_id: report.actorPublicId,
    actor_group_id: report.actorGroupPublicId,
    released_at: report.releasedAt,
  };
};

/**
 * Gives back the units reported with the key, which may then be reported
 * again. A key that holds none, unknown or already released, changes nothing.
 */
export const releaseUnits = async (args: {
  projectId: number;
  projectPublicId: string;
  idempotencyKey: string | undefined;
}): Promise<ReturnType<typeof mapRelease>> => {
  const { projectId, projectPublicId, idempotencyKey } = args;
  log('releaseUnits: project=%d', projectId);
  if (idempotencyKey === undefined) {
    throw new DomainError(
      'VALIDATION_FAILED',
      'idempotency_key is required: it names the report to release.'
    );
  }
  const answer = (report: ReportInstance | null) => {
    return mapRelease({ projectPublicId, idempotencyKey, report });
  };
  const named = await db.QuotaUnitReport.findOne({
    where: { projectId, idempotencyKey, releasedAt: null },
  });
  if (!named) return answer(null);
  const { id, unit, actorPublicId, actorGroupPublicId } = named;
  // Before the lock, whose holder must need no second connection.
  const { subject } = await resolveEndUserSubject({
    projectId,
    agent: null,
    endUser: { actorId: actorPublicId, actorGroupId: actorGroupPublicId },
  });
  return writeProjectUnits({
    projectId,
    write: async ({ transaction, now }) => {
      const read = { subject, unit, now, transaction };
      const report = await db.QuotaUnitReport.findOne({
        where: { id, releasedAt: null },
        transaction,
      });
      if (!report) return answer(null);
      await assertNotWindowed({ ...read, actorGroupPublicId });
      await report.update({ releasedAt: now }, { transaction });
      await rearm({ budgets: await unitBudgets(read), transaction });
      return answer(report);
    },
  });
};

/** Whose units the holdings are: a group's, or an actor's outside any. */
const holderOf = async (args: {
  subject: CallSubject;
  transaction: Transaction;
}) => {
  const { actor, actorGroupPublicId } = args.subject;
  if (actorGroupPublicId !== null) return { actorGroupPublicId };
  return {
    actorGroupPublicId: null,
    ...(actor
      ? await heldByActor({
          id: actor.publicId,
          transaction: args.transaction,
        })
      : { actorPublicId: null }),
  };
};

const assertHoldings = (
  args: UnitHolderRequest & { idempotencyKeys: string[] }
): void => {
  assertUnitName(args.unit);
  if (args.actorId !== undefined && args.actorGroupId !== undefined) {
    throw new DomainError(
      'VALIDATION_FAILED',
      "actor_id and actor_group_id name two holders: a group's holdings are of all its members."
    );
  }
  if (args.idempotencyKeys.length > MAX_HOLDINGS) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `idempotency_keys holds at most ${MAX_HOLDINGS} keys.`
    );
  }
};

/** The keys to add; one held of another unit or by someone else is refused. */
const missingKeys = async (args: {
  held: Held;
  keys: string[];
  transaction: Transaction;
}): Promise<string[]> => {
  const { held, keys, transaction } = args;
  const keysAmong = async (where: Record<string, unknown>) => {
    const rows = await db.QuotaUnitReport.findAll({
      where: { ...where, idempotencyKey: keys },
      attributes: ['idempotencyKey'],
      transaction,
    });
    return new Set(
      rows.map(({ idempotencyKey }) => {
        return idempotencyKey;
      })
    );
  };
  const kept = await keysAmong(held);
  const taken = await keysAmong({
    projectId: held.projectId,
    releasedAt: null,
  });
  const missing = keys.filter((key) => {
    return !kept.has(key);
  });
  const reused = missing.find((key) => {
    return taken.has(key);
  });
  if (reused === undefined) return missing;
  throw idempotencyKeyReused({
    idempotencyKey: reused,
    claimedBy: 'unit report',
  });
};

/**
 * Makes `idempotencyKeys` all the subscriber holds of the unit: what is missing
 * is added whatever the limit, since it exists, and what is absent is released.
 */
export const setUnitHoldings = async (
  args: UnitHolderRequest & { idempotencyKeys: string[] }
) => {
  const { projectId, unit } = args;
  log('setUnitHoldings: project=%d unit=%s', projectId, unit);
  assertHoldings(args);
  const keys = [...new Set(args.idempotencyKeys)];
  const subject = await resolveNamedSubject(args);
  const { actorGroupPublicId } = subject;
  const actorPublicId = subject.actor?.publicId ?? null;

  return writeProjectUnits({
    projectId,
    write: async ({ transaction, now }) => {
      const read = { subject, unit, now, transaction };
      await assertNotWindowed({ ...read, actorGroupPublicId });
      const held = {
        projectId,
        unit,
        releasedAt: null,
        ...(await holderOf({ subject, transaction })),
      };

      const releasing = {
        ...held,
        ...(keys.length > 0 ? { idempotencyKey: { [Op.notIn]: keys } } : {}),
      };
      if (actorGroupPublicId !== null) {
        await assertMembersNotWindowed({ releasing, transaction });
      }
      const [released] = await db.QuotaUnitReport.update(
        { releasedAt: now },
        { where: releasing, transaction }
      );

      const missing = await missingKeys({ held, keys, transaction });
      await db.QuotaUnitReport.bulkCreate(
        missing.map((idempotencyKey) => {
          return {
            projectId,
            unit,
            quantity: 1,
            actorPublicId,
            actorGroupPublicId,
            idempotencyKey,
            createdAt: now,
          };
        }),
        { transaction }
      );

      const used = await db.QuotaUnitReport.sum('quantity', {
        where: held,
        transaction,
      });
      const budgets = await unitBudgets(read);
      if (released > 0) await rearm({ budgets, transaction });
      return {
        project_id: args.projectPublicId,
        unit,
        actor_id: actorPublicId,
        actor_group_id: actorGroupPublicId,
        added: missing.length,
        released,
        used: Number(used ?? 0),
        quotas: budgets.map((budget) => {
          return mapUnitBudget({ budget, now });
        }),
      };
    },
  });
};
