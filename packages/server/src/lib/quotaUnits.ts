/**
 * The units an app reports of its own events and the `units` quotas that hold
 * them. A report is the admission: it is counted, or refused whole, before the
 * work it stands for starts.
 */
import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import { lockForTransaction } from './advisoryLocks';
import type { CallSubject } from './callSubject';
import type { Transaction } from './dbTransaction';
import { idempotencyKeyReused } from './idempotencyClaim';
import { loggableError } from './loggableError';
import { resolveNamedSubject } from './namedSubject';
import { quotaBreachError, unitBreach } from './quotaBreach';
import { firstBreach } from './quotaEnforcement';
import { fireQuotaExceeded } from './quotaEvents';
import { namedByScope, spendQuotaMatches } from './quotaScopeMatch';
import { type HeldQuota, isSubscriptionQuota } from './quotaTerms';
import { usedUnits } from './quotaUnitCount';
import { validateUnitName } from './quotaUnitShape';
import { incrementCounter, keyOwner, notifyOnce } from './quotaWindowCounters';
import { windowPeriod } from './quotaWindows';
import { subscriptionQuotasOf } from './subscriptionQuotas';

const log = createDebug('naturali-engine:quotas');

type ReportInstance = InstanceType<(typeof db)['QuotaUnitReport']>;

const MAX_QUANTITY = 1_000_000;

/** Units and whose they are, as a request names them. */
export type UnitHolderRequest = {
  projectId: number;
  projectPublicId: string;
  unit: string;
  actorId?: string;
  actorGroupId?: string;
  /** The app's id of what the units are of, stored and compared as it is. */
  key?: string;
};

export type UnitRequest = UnitHolderRequest & { quantity: number };

export const assertUnitName = (unit: string): void => {
  const unitError = validateUnitName(unit);
  if (unitError) throw new DomainError('VALIDATION_FAILED', unitError);
};

const assertUnits = (args: { unit: string; quantity: number }): void => {
  assertUnitName(args.unit);
  const { quantity } = args;
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `quantity must be an integer from 1 to ${MAX_QUANTITY}.`
    );
  }
};

export type UnitBudget = {
  quota: HeldQuota;
  /** Null for a `per_key` quota read without a key. */
  used: number | null;
  limit: number;
};

export type UnitRead = {
  subject: CallSubject;
  unit: string;
  now: Date;
  transaction?: Transaction;
};

/** Every `units` quota the subject answers to. */
export const unitQuotasOf = async (args: UnitRead): Promise<HeldQuota[]> => {
  const { subject, unit, now, transaction } = args;
  const rows = await db.Quota.findAll({
    where: { projectId: subject.projectId, metric: 'units', unit },
    order: [['id', 'ASC']],
    transaction,
  });
  const metrics = ['units'] as const;
  return [
    ...rows.filter((quota) => {
      return spendQuotaMatches({ quota, subject });
    }),
    ...(
      await subscriptionQuotasOf({ subject, metrics, now, transaction })
    ).filter((quota) => {
      return quota.unit === unit;
    }),
  ];
};

/** Each of them, with what its window holds, of `key` where it is `per_key`. */
export const unitBudgets = async (
  args: UnitRead & { key: string | null }
): Promise<UnitBudget[]> => {
  const { subject, key, now, transaction } = args;
  const budgets: UnitBudget[] = [];
  for (const quota of await unitQuotasOf(args)) {
    const heldBy = namedByScope({ scope: quota.scope, subject });
    const count = { quota, heldBy, now, transaction };
    const used = !quota.perKey
      ? await usedUnits(count)
      : key === null
        ? null
        : await usedUnits({ ...count, key });
    budgets.push({ quota, used, limit: Number(quota.limit) });
  }
  return budgets;
};

export const mapUnitBudget = (args: { budget: UnitBudget; now: Date }) => {
  const { quota, used, limit } = args.budget;
  return {
    ...(isSubscriptionQuota(quota)
      ? { quota_id: null, subscription_id: quota.subscription.publicId }
      : { quota_id: quota.publicId, subscription_id: null }),
    scope: quota.scope,
    scope_ref: quota.scopeRef,
    per_key: quota.perKey,
    window: quota.window,
    mode: quota.mode,
    limit,
    used,
    remaining: used === null ? null : Math.max(0, limit - used),
    excess: used === null ? null : Math.max(0, used - limit),
    resets_at: windowPeriod({ window: quota.window, now: args.now }).resetsAt,
  };
};

/**
 * Runs `write` with no other report, release or holdings of the project
 * beside it, so what it counts stays true until it commits.
 */
export const writeProjectUnits = <Result>(args: {
  projectId: number;
  write: (at: { transaction: Transaction; now: Date }) => Promise<Result>;
}): Promise<Result> => {
  return db.sequelize.transaction(async (transaction) => {
    await lockForTransaction({
      sequelize: db.sequelize,
      transaction,
      namespace: 'projectUnitReports',
      id: args.projectId,
    });
    return args.write({ transaction, now: new Date() });
  });
};

/** A `per_key` quota cannot count units that name no key. */
export const keyRequired = (args: { unit: string }): DomainError => {
  return new DomainError(
    'VALIDATION_FAILED',
    `key is required: a per_key quota counts '${args.unit}' for each key.`,
    { field: 'key' }
  );
};

type CountedBudget = UnitBudget & { used: number };

const isCounted = (budget: UnitBudget): budget is CountedBudget => {
  return budget.used !== null;
};

/** The budgets `quantity` more units go past. */
const exceededBy = (args: {
  budgets: UnitBudget[];
  quantity: number;
}): CountedBudget[] => {
  return args.budgets.filter(isCounted).filter(({ used, limit }) => {
    return used + args.quantity > limit;
  });
};

const refusing = (budgets: CountedBudget[]): CountedBudget[] => {
  return budgets.filter(({ quota }) => {
    return quota.mode === 'enforce';
  });
};

const mapReport = (args: {
  report: ReportInstance;
  projectPublicId: string;
}) => {
  const { report } = args;
  return {
    project_id: args.projectPublicId,
    unit: report.unit,
    quantity: report.quantity,
    actor_id: report.actorPublicId,
    actor_group_id: report.actorGroupPublicId,
    key: report.key,
    idempotency_key: report.idempotencyKey,
    created_at: report.createdAt,
  };
};

/** The report `idempotencyKey` names; any other than `values` is refused. */
const claimedReport = async (args: {
  values: Record<string, unknown> & { projectId: number };
  idempotencyKey: string;
  transaction: Transaction;
}): Promise<ReportInstance | null> => {
  const { values, idempotencyKey, transaction } = args;
  const report = await db.QuotaUnitReport.findOne({
    where: { projectId: values.projectId, idempotencyKey, releasedAt: null },
    transaction,
  });
  if (!report) return null;
  const same = Object.entries(values).every(([column, value]) => {
    return report.get(column) === value;
  });
  if (!same) {
    throw idempotencyKeyReused({ idempotencyKey, claimedBy: 'unit report' });
  }
  return report;
};

/** Announces a breach once per window, and per key where the quota is `per_key`. */
const announceOnce = async (args: {
  quota: HeldQuota;
  key: string | null;
  observedValue: number;
  now: Date;
}): Promise<void> => {
  const { quota, now, observedValue } = args;
  const key = quota.perKey && args.key !== null ? args.key : undefined;
  const windowKey = windowPeriod({ window: quota.window, now }).key;
  const notify = () => {
    return fireQuotaExceeded({
      quota,
      projectId: Number(quota.projectId),
      windowKey,
      observedValue,
      now,
      key,
    });
  };
  if (key === undefined || isSubscriptionQuota(quota)) {
    await notify();
    return;
  }
  const counter = {
    quotaId: Number(quota.get('id')),
    owner: keyOwner(key),
    windowKey,
  };
  const { fired } = await incrementCounter({ counter, now });
  if (!fired) await notifyOnce({ counter, now, notify });
};

/** Announces each breach; a report stands or falls without it. */
const announce = async (args: {
  exceeded: CountedBudget[];
  quantity: number;
  key: string | null;
  now: Date;
}): Promise<void> => {
  const { key, now } = args;
  for (const { quota, used } of args.exceeded) {
    try {
      const observedValue = used + args.quantity;
      await announceOnce({ quota, key, observedValue, now });
    } catch (error) {
      log('announce: breach not notified %o', loggableError(error));
    }
  }
};

/**
 * Counts the units once per key, or refuses them all when they go past an
 * `enforce` quota. The project's reports are serialized, so no two both take
 * the last unit; a key already counted replays before any quota is read.
 */
export const reportUnits = async (
  args: UnitRequest & { idempotencyKey: string | undefined }
): Promise<{
  report: ReturnType<typeof mapReport>;
  created: boolean;
}> => {
  const { projectId, projectPublicId, unit, quantity, idempotencyKey } = args;
  log('reportUnits: project=%d unit=%s quantity=%d', projectId, unit, quantity);
  if (idempotencyKey === undefined) {
    throw new DomainError(
      'VALIDATION_FAILED',
      'idempotency_key is required: it names the event, so a retry counts once.'
    );
  }
  assertUnits(args);
  const key = args.key ?? null;
  const subject = await resolveNamedSubject(args);
  const values = {
    projectId,
    unit,
    key,
    quantity,
    actorPublicId: subject.actor?.publicId ?? null,
    actorGroupPublicId: subject.actorGroupPublicId,
  };

  const { report, created, exceeded, now } = await writeProjectUnits({
    projectId,
    write: async ({ transaction, now }) => {
      const claimed = await claimedReport({
        values,
        idempotencyKey,
        transaction,
      });
      if (claimed) {
        return { report: claimed, created: false, exceeded: [], now };
      }
      const read = { subject, unit, key, now, transaction };
      const budgets = await unitBudgets(read);
      if (!budgets.every(isCounted)) throw keyRequired({ unit });
      const exceeded = exceededBy({ budgets, quantity });
      if (refusing(exceeded).length > 0) {
        return { report: null, created: false, exceeded, now };
      }
      const report = await db.QuotaUnitReport.create(
        { ...values, idempotencyKey, createdAt: now },
        { transaction }
      );
      return { report, created: true, exceeded, now };
    },
  });

  // Outside the transaction, whose lock every other report waits for. A
  // refused report was counted by no `monitor` quota, so none announces it.
  await announce({
    exceeded: report ? exceeded : refusing(exceeded),
    quantity,
    key,
    now,
  });
  if (report) {
    return { report: mapReport({ report, projectPublicId }), created };
  }
  const breach = firstBreach(
    refusing(exceeded).map(({ quota, used }) => {
      return unitBreach({ quota, used, key, now });
    })
  );
  if (!breach) throw new Error('A refused unit report names no breach.');
  throw quotaBreachError(breach);
};

/**
 * What is left of each `units` quota the subject answers to, and whether
 * `quantity` more fit now, which no unit without the key a `per_key` quota
 * needs does. It reserves nothing: only a report does.
 */
export const readUnitAllowance = async (args: UnitRequest) => {
  assertUnits(args);
  const { unit, quantity } = args;
  log('readUnitAllowance: project=%d unit=%s', args.projectId, unit);
  const subject = await resolveNamedSubject(args);
  const now = new Date();
  const key = args.key ?? null;
  const budgets = await unitBudgets({ subject, unit, key, now });
  return {
    project_id: args.projectPublicId,
    unit,
    quantity,
    actor_id: subject.actor?.publicId ?? null,
    actor_group_id: subject.actorGroupPublicId,
    key,
    allowed:
      budgets.every(isCounted) &&
      refusing(exceededBy({ budgets, quantity })).length === 0,
    quotas: budgets.map((budget) => {
      return mapUnitBudget({ budget, now });
    }),
  };
};
