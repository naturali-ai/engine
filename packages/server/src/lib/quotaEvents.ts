import type { AuditIntent } from '@ttoss/audit';
import createDebug from 'debug';

import { db } from '../db';
import {
  beginSystemAudited,
  completeSystemAudited,
  type SystemAuditEntry,
} from './auditor';
import type { PricingCoverage } from './costEnforceability';
import type { Transaction } from './dbTransaction';
import { resolveProjectPublicId } from './eventBus';
import { fileException } from './exceptions';
import { loggableError } from './loggableError';
import { loadCurrentUsage } from './quotaCurrentUsage';
import { readWrittenQuota } from './quotas';
import { countsEachProject } from './quotaShape';
import {
  type HeldQuota,
  isSubscriptionQuota,
  type QuotaRow,
} from './quotaTerms';
import { clearKeyNotices } from './quotaWindowCounters';
import { STOCK_QUOTA_WINDOW } from './quotaWindows';
import { emitLoadedRecordEvent } from './recordEvents';
import {
  clearSubscriptionWindowFired,
  isSubscriptionWindowFired,
  markSubscriptionWindowFired,
} from './subscriptionQuotaEvents';

const log = createDebug('naturali-engine:quotas');

// Fired on the first breach within a window, in both modes: a `monitor` quota
// fires this and nothing else, an `enforce` one fires it alongside the 429.
export const QUOTA_EXCEEDED_EVENT = 'quotas.exceeded';

/** The record a quota is read from: its own, or the subscription's. */
const heldQuotaId = (quota: HeldQuota): string => {
  return isSubscriptionQuota(quota)
    ? quota.subscription.publicId
    : quota.publicId;
};

/**
 * Files a `quota_unpriced` exception for a `cost_usd` quota whose window metered
 * usage no price row covered.
 *
 * Such a cap aggregates less than was actually spent, so it under-enforces or —
 * when nothing at all was priced — can never breach: the cap looks healthy
 * through the API while protecting a fraction of what it claims to. That is the
 * one case where a quota fails *open* silently, so it is surfaced for triage
 * rather than logged. The exceptions queue is the right home — it already
 * carries severity, an `exceptions.created` webhook, and an acknowledge/resolve
 * lifecycle.
 *
 * **A partly-priced window files the same item as a blacked-out one**.
 * The fix is identical — price the rows in `unpricedRows` — and the refusal is
 * the only thing the two shapes differ on, so a separate kind would split one
 * degraded cap across two triage items and halve the occurrence count that says
 * how many generations ran under it.
 *
 * Deduped on the quota (not the window): "this cap is not measuring what it
 * caps" is one issue to triage, and the occurrence count then reads as how many
 * generations ran under it. Once resolved, a later recurrence files a fresh
 * item.
 */
export const reportUnpricedCostQuota = async (args: {
  quota: HeldQuota;
  coverage: PricingCoverage;
  /** The project whose work met the gap; an organization's quota files there. */
  projectId: number;
}): Promise<void> => {
  const { quota, coverage } = args;
  const quotaId = heldQuotaId(quota);

  log(
    'reportUnpricedCostQuota: quota=%s window=%s metered=%d unpricedEvents=%d unpricedRows=%d',
    quotaId,
    quota.window,
    coverage.meteredEventCount,
    coverage.unpricedEventCount,
    coverage.unpricedRows.length
  );

  await fileException({
    projectId: args.projectId,
    kind: 'quota_unpriced',
    title: `Cost quota ${quotaId} cannot be enforced: the window metered usage no price row covered`,
    dedupKey: `quota_unpriced:${quotaId}`,
    detail: {
      quotaId,
      metric: quota.metric,
      scope: quota.scope,
      scopeRef: quota.scopeRef,
      meterType: quota.meterType,
      window: quota.window,
      limit: Number(quota.limit),
      meteredEventCount: coverage.meteredEventCount,
      unpricedEventCount: coverage.unpricedEventCount,
      // Which price rows are missing — the operator's next question, and what a
      // count alone leaves them hunting for.
      unpricedRows: coverage.unpricedRows,
    },
  });
};

type Breach = {
  projectId: number;
  windowKey: string;
  observedValue: number;
  now: Date;
  /** The `key` a `per_key` quota's breach is of. */
  key?: string;
};

type StoredBreach = Breach & { projectPublicId: string };

const monitorBreachEntry = (
  args: StoredBreach & { quota: HeldQuota }
): SystemAuditEntry => {
  const { quota } = args;
  return {
    projectId: args.projectId,
    projectPublicId: args.projectPublicId,
    ...(isSubscriptionQuota(quota)
      ? {
          action: 'subscriptions:MonitorBreach',
          resourceType: 'subscription',
          resourceId: quota.subscription.publicId,
        }
      : {
          action: 'quotas:MonitorBreach',
          resourceType: 'quota',
          resourceId: quota.publicId,
        }),
    detail: {
      kind: 'quota_monitor_breach',
      metric: quota.metric,
      scope: quota.scope,
      scopeRef: quota.scopeRef,
      meterType: quota.meterType,
      unit: quota.unit,
      ...(args.key === undefined ? {} : { key: args.key }),
      window: quota.window,
      windowKey: args.windowKey,
      limit: Number(quota.limit),
      observedValue: args.observedValue,
    },
  };
};

/**
 * Whether one mark says the quota fired. One counting each project or key
 * apart keeps a mark on each counter (`notifyOnce`).
 */
const keepsOneMark = (quota: QuotaRow): boolean => {
  return !countsEachProject(quota) && !quota.perKey;
};

/** Marks the window fired, with the event that announces it. */
const markWindowFired = async (
  args: StoredBreach & { quota: QuotaRow }
): Promise<void> => {
  const { quota } = args;
  // Aggregated before the transaction, which only marks the window.
  const usage = await loadCurrentUsage({ quota, now: args.now });
  await db.sequelize.transaction(async (transaction) => {
    await quota.update(
      {
        ...(keepsOneMark(quota) ? { firedWindowKey: args.windowKey } : {}),
        lastFiredAt: args.now,
      },
      { transaction }
    );
    await emitLoadedRecordEvent({
      transaction,
      type: QUOTA_EXCEEDED_EVENT,
      projectId: args.projectId,
      projectPublicId: args.projectPublicId,
      resourceType: 'quota',
      resourceId: quota.publicId,
      load: () => {
        return readWrittenQuota({ quota, usage, transaction });
      },
      facts: {
        window_key: args.windowKey,
        observed_value: args.observedValue,
        ...(args.key === undefined ? {} : { key: args.key }),
      },
      place: () => {
        return {};
      },
      timestamp: args.now.toISOString(),
    });
  });
};

const announceBreach = (
  args: StoredBreach & { quota: HeldQuota }
): Promise<void> => {
  const { quota } = args;
  return isSubscriptionQuota(quota)
    ? markSubscriptionWindowFired({ ...args, quota })
    : markWindowFired({ ...args, quota });
};

/**
 * Lets the next breach of a quota with no window to turn fire again, once what
 * it counts is back within its limit: of `keys` alone when it is `per_key`.
 */
export const clearQuotaFired = async (args: {
  quota: HeldQuota;
  keys: string[];
  transaction: Transaction;
}): Promise<void> => {
  const { quota, keys, transaction } = args;
  if (isSubscriptionQuota(quota)) {
    await clearSubscriptionWindowFired({ quota, keys, transaction });
  } else if (quota.perKey) {
    await clearKeyNotices({
      quotaId: Number(quota.get('id')),
      keys,
      windowKey: STOCK_QUOTA_WINDOW,
      transaction,
    });
  } else if (quota.firedWindowKey !== null) {
    await quota.update({ firedWindowKey: null }, { transaction, silent: true });
  }
};

const isWindowFired = async (args: {
  quota: HeldQuota;
  windowKey: string;
  key?: string;
}): Promise<boolean> => {
  const { quota, windowKey, key } = args;
  return isSubscriptionQuota(quota)
    ? isSubscriptionWindowFired({ quota, windowKey, key })
    : quota.firedWindowKey === windowKey;
};

/**
 * Fires `quotas.exceeded`, or `subscriptions.quota_exceeded` for a plan's
 * quota, once per window, in `projectId`: a project's quota fires in its own
 * project, an organization's in the project whose work crossed it. A `monitor`
 * breach never blocks, so its audit entry is its only durable trace beyond the
 * webhook: its intent is stored before the window is marked fired. When it, or
 * the event, cannot be stored, nothing is marked and the next breaching
 * request fires again. `enforce` breaches surface as the `429` the audit
 * middleware records. Answers whether the window's breach is announced.
 */
export const fireQuotaExceeded = async (
  args: Breach & { quota: HeldQuota }
): Promise<boolean> => {
  const { quota } = args;
  if (await isWindowFired({ ...args, quota })) return true;

  const projectPublicId = await resolveProjectPublicId({
    projectId: args.projectId,
  });
  const auditEntry =
    quota.mode === 'monitor'
      ? monitorBreachEntry({ ...args, projectPublicId })
      : null;
  let intent: AuditIntent | null = null;
  if (auditEntry) {
    try {
      intent = await beginSystemAudited(auditEntry);
    } catch (error) {
      log('fireQuotaExceeded: breach not audited %o', loggableError(error));
      return false;
    }
  }

  try {
    await announceBreach({ ...args, projectPublicId });
  } catch (error) {
    log('fireQuotaExceeded: breach not fired %o', loggableError(error));
    if (intent && auditEntry) {
      await completeSystemAudited({
        intent,
        entry: auditEntry,
        outcome: 'failure',
      });
    }
    return false;
  }

  log(
    'fireQuotaExceeded: %s scope=%s metric=%s window=%s mode=%s value=%d',
    heldQuotaId(quota),
    quota.scope,
    quota.metric,
    quota.window,
    quota.mode,
    args.observedValue
  );

  if (intent && auditEntry) {
    await completeSystemAudited({
      intent,
      entry: auditEntry,
      outcome: 'success',
    });
  }
  return true;
};
