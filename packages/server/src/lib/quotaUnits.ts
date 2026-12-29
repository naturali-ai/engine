/**
 * The units an app reports of its own events and the `units` quotas that hold
 * them. A report is the admission: it is counted, or refused whole, before the
 * work it stands for starts.
 */
import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import { assertActorGroupMember } from './actorGroupContext';
import { lockForTransaction } from './advisoryLocks';
import { type CallSubject, resolveEndUserSubject } from './callSubject';
import type { Transaction } from './dbTransaction';
import { idempotencyKeyReused } from './idempotencyClaim';
import { loggableError } from './loggableError';
import { limitBreach, quotaBreachError } from './quotaBreach';
import { firstBreach } from './quotaEnforcement';
import { fireQuotaExceeded } from './quotaEvents';
import { namedByScope, spendQuotaMatches } from './quotaScopeMatch';
import { type HeldQuota, isSubscriptionQuota } from './quotaTerms';
import { usedUnits } from './quotaUnitCount';
import { validateUnitName } from './quotaUnitShape';
import { type QuotaWindow, windowKeyFor, windowResetsAt } from './quotaWindows';
import { subscriptionQuotasOf } from './subscriptionQuotas';

const log = createDebug('naturali-engine:quotas');

type ReportInstance = InstanceType<(typeof db)['QuotaUnitReport']>;

const MAX_QUANTITY = 1_000_000;

/** What a report counts and for whom, as its request names it. */
export type UnitRequest = {
  projectId: number;
  projectPublicId: string;
  unit: string;
  quantity: number;
  actorId?: string;
  actorGroupId?: string;
};

const assertUnits = (args: { unit: string; quantity: number }): void => {
  const unitError = validateUnitName(args.unit);
  if (unitError) throw new DomainError('VALIDATION_FAILED', unitError);
  const { quantity } = args;
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `quantity must be an integer from 1 to ${MAX_QUANTITY}.`
    );
  }
};

/** Whose units they are; a name that resolves to no one is refused, never counted loose. */
const resolveUnitSubject = async (args: UnitRequest): Promise<CallSubject> => {
  const { actorId, actorGroupId } = args;
  const { subject } = await resolveEndUserSubject({
    projectId: args.projectId,
    agent: null,
    endUser: { actorId, actorGroupId: actorGroupId ?? null },
  });
  if (actorId !== undefined && !subject.actor) {
    throw new DomainError('ACTOR_NOT_FOUND', `Actor '${actorId}' not found.`);
  }
  if (actorGroupId !== undefined && !subject.actorGroupPublicId) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `actor_group_id '${actorGroupId}' does not reference an actor group in this project.`
    );
  }
  if (subject.actor && subject.actorGroupPublicId) {
    await assertActorGroupMember({
      group: subject.actorGroupPublicId,
      actor: subject.actor.publicId,
    });
  }
  return subject;
};

type UnitBudget = { quota: HeldQuota; used: number; limit: number };

/** Every `units` quota the subject answers to, with what its window holds. */
const unitBudgets = async (args: {
  subject: CallSubject;
  unit: string;
  now: Date;
  transaction?: Transaction;
}): Promise<UnitBudget[]> => {
  const { subject, unit, now, transaction } = args;
  const rows = await db.Quota.findAll({
    where: { projectId: subject.projectId, metric: 'units', unit },
    order: [['id', 'ASC']],
    transaction,
  });
  const metrics = ['units'] as const;
  const quotas: HeldQuota[] = [
    ...rows.filter((quota) => {
      return spendQuotaMatches({ quota, subject });
    }),
    ...(
      await subscriptionQuotasOf({ subject, metrics, now, transaction })
    ).filter((quota) => {
      return quota.unit === unit;
    }),
  ];
  const budgets: UnitBudget[] = [];
  for (const quota of quotas) {
    const heldBy = namedByScope({ scope: quota.scope, subject });
    const used = await usedUnits({ quota, heldBy, now, transaction });
    budgets.push({ quota, used, limit: Number(quota.limit) });
  }
  return budgets;
};

/** The budgets `quantity` more units go past. */
const exceededBy = (args: {
  budgets: UnitBudget[];
  quantity: number;
}): UnitBudget[] => {
  return args.budgets.filter(({ used, limit }) => {
    return used + args.quantity > limit;
  });
};

const refusing = (budgets: UnitBudget[]): UnitBudget[] => {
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
    idempotency_key: report.idempotencyKey,
    created_at: report.createdAt,
  };
};

/** The report the key names; one of other units or of someone else is refused. */
const claimedReport = async (args: {
  values: Record<string, unknown> & { projectId: number };
  idempotencyKey: string;
  transaction: Transaction;
}): Promise<ReportInstance | null> => {
  const { values, idempotencyKey, transaction } = args;
  const report = await db.QuotaUnitReport.findOne({
    where: { projectId: values.projectId, idempotencyKey },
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

/** Announces each breach, once per window; a report stands or falls without it. */
const announce = async (args: {
  exceeded: UnitBudget[];
  quantity: number;
  now: Date;
}): Promise<void> => {
  const { now } = args;
  for (const { quota, used } of args.exceeded) {
    try {
      await fireQuotaExceeded({
        quota,
        projectId: Number(quota.projectId),
        windowKey: windowKeyFor({ window: quota.window as QuotaWindow, now }),
        observedValue: used + args.quantity,
        now,
      });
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
  const subject = await resolveUnitSubject(args);
  const values = {
    projectId,
    unit,
    quantity,
    actorPublicId: subject.actor?.publicId ?? null,
    actorGroupPublicId: subject.actorGroupPublicId,
  };

  const { report, created, exceeded, now } = await db.sequelize.transaction(
    async (transaction) => {
      await lockForTransaction({
        sequelize: db.sequelize,
        transaction,
        namespace: 'projectUnitReports',
        id: projectId,
      });
      const now = new Date();
      const claimed = await claimedReport({
        values,
        idempotencyKey,
        transaction,
      });
      if (claimed) {
        return { report: claimed, created: false, exceeded: [], now };
      }
      const budgets = await unitBudgets({ subject, unit, now, transaction });
      const exceeded = exceededBy({ budgets, quantity });
      if (refusing(exceeded).length > 0) {
        return { report: null, created: false, exceeded, now };
      }
      const report = await db.QuotaUnitReport.create(
        { ...values, idempotencyKey, createdAt: now },
        { transaction }
      );
      return { report, created: true, exceeded, now };
    }
  );

  // Outside the transaction, whose lock every other report waits for. A
  // refused report was counted by no `monitor` quota, so none announces it.
  await announce({
    exceeded: report ? exceeded : refusing(exceeded),
    quantity,
    now,
  });
  if (report) {
    return { report: mapReport({ report, projectPublicId }), created };
  }
  const breach = firstBreach(
    refusing(exceeded).map(({ quota, used }) => {
      return limitBreach({ quota, used, now });
    })
  );
  if (!breach) throw new Error('A refused unit report names no breach.');
  throw quotaBreachError(breach);
};

/**
 * What is left of each `units` quota the subject answers to, and whether
 * `quantity` more fit now. It reserves nothing: only a report does.
 */
export const readUnitAllowance = async (args: UnitRequest) => {
  assertUnits(args);
  const { unit, quantity } = args;
  log('readUnitAllowance: project=%d unit=%s', args.projectId, unit);
  const subject = await resolveUnitSubject(args);
  const now = new Date();
  const budgets = await unitBudgets({ subject, unit, now });
  return {
    project_id: args.projectPublicId,
    unit,
    quantity,
    actor_id: subject.actor?.publicId ?? null,
    actor_group_id: subject.actorGroupPublicId,
    allowed: refusing(exceededBy({ budgets, quantity })).length === 0,
    quotas: budgets.map(({ quota, used, limit }) => {
      return {
        ...(isSubscriptionQuota(quota)
          ? { quota_id: null, subscription_id: quota.subscription.publicId }
          : { quota_id: quota.publicId, subscription_id: null }),
        scope: quota.scope,
        scope_ref: quota.scopeRef,
        window: quota.window,
        mode: quota.mode,
        limit,
        used,
        remaining: Math.max(0, limit - used),
        excess: Math.max(0, used - limit),
        resets_at: windowResetsAt({ window: quota.window as QuotaWindow, now }),
      };
    }),
  };
};
