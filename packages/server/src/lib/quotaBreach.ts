/**
 * What a breached quota is, and the response it becomes.
 *
 * Kept in its own module (like `quotaShape.ts` and `quotaWindows.ts`) so the
 * enforcement families — the windowed evaluators in `quotaEnforcement.ts`, the
 * stock caps in `quotaStorage.ts` and `quotaTriggers.ts` — share one breach
 * vocabulary and one error body without one importing another.
 */

import {
  DomainError,
  type OrganizationQuotaRefusal,
  organizationQuotaRefusal,
} from '../errors';
import type { UnpricedRow } from './costEnforceability';

/**
 * Why the quota refused the work.
 *
 * `limit_exceeded` is the ordinary case: the window aggregate reached the cap.
 * `unpriced_usage` is a `cost_usd` cap the platform cannot evaluate at all —
 * the window metered usage and priced none of it, so the aggregate is 0 no
 * matter what was actually spent. `storage_exceeded` is a stock cap: the
 * project's stored footprint is already over the byte limit, so what clears it
 * is deleting content. `count_exceeded` is a count of records at its limit:
 * deleting one clears it.
 *
 * They are not interchangeable, and what clears each is what separates them:
 * the first when the window rolls, the second when pricing is configured, the
 * last two only when what is held shrinks.
 */
export type QuotaBreachReason =
  'limit_exceeded' | 'unpriced_usage' | 'storage_exceeded' | 'count_exceeded';

/** The attribution every breach carries, whatever kind of cap raised it. */
type BreachedQuota = {
  quotaId: string;
  scope: string;
  scopeRef: string | null;
  metric: string;
  window: string;
  limit: number;
};

/**
 * A breach of a windowed cap, and the two fields that only such a cap has: a
 * window to reset and a `Retry-After` to promise. A union rather than optional
 * fields, so the response builder and the middleware reach them by narrowing
 * on `reason` instead of guarding a value that is always there.
 */
export type WindowedQuotaBreach = BreachedQuota & {
  reason: 'limit_exceeded' | 'unpriced_usage';
  resetsAt: Date;
  retryAfter: number;
  /** Populated only on an `unpriced_usage` breach — the rows to price. */
  unpricedRows?: UnpricedRow[];
  /** The window's measured value, where the cap reports it (`runs`). */
  used?: number;
};

/** A breach of a stock cap: no window, no retry, and a footprint to report. */
type StorageQuotaBreach = BreachedQuota & {
  reason: 'storage_exceeded';
  currentBytes: number;
};

/** A breach of a record count: no window, no retry, and the count held. */
type CountQuotaBreach = BreachedQuota & {
  reason: 'count_exceeded';
  used: number;
};

export type QuotaBreach =
  WindowedQuotaBreach | StorageQuotaBreach | CountQuotaBreach;

/** The registered refusal as a relayed wire code, when one is registered. */
const relayedAs = (refusal: OrganizationQuotaRefusal | null) => {
  return refusal
    ? {
        relayed: {
          code: refusal.code,
          httpStatus: refusal.status,
          hint: refusal.hint,
        },
      }
    : undefined;
};

/**
 * An organization's storage breach: the deployment's registered refusal when
 * it registers one, else `QUOTA_STORAGE_EXCEEDED`. It names no quota, which no
 * project's credential can read.
 */
const organizationStorageError = (breach: StorageQuotaBreach): DomainError => {
  const refusal = organizationQuotaRefusal({ metric: 'storage_bytes' });
  return new DomainError(
    'QUOTA_STORAGE_EXCEEDED',
    `The organization stores more than its ${breach.limit}-byte limit.`,
    {
      ...refusal?.meta,
      metric: breach.metric,
      limit: breach.limit,
      used: breach.currentBytes,
    },
    relayedAs(refusal)
  );
};

/**
 * An organization's runs breach: the deployment's registered refusal when it
 * registers one, else `QUOTA_EXCEEDED`. It names no quota either.
 */
const organizationRunsError = (breach: WindowedQuotaBreach): DomainError => {
  const refusal = organizationQuotaRefusal({ metric: 'runs' });
  return new DomainError(
    'QUOTA_EXCEEDED',
    `The organization has used its ${breach.limit} runs for this window.`,
    {
      ...refusal?.meta,
      metric: breach.metric,
      limit: breach.limit,
      used: breach.used ?? breach.limit,
      window: breach.window,
      resets_at: breach.resetsAt.toISOString(),
    },
    relayedAs(refusal)
  );
};

/**
 * A count breach: an organization's is the deployment's registered refusal
 * when it registers one and names no quota; a project's names its quota.
 * Neither carries `resets_at`, so no `Retry-After` is promised.
 */
const countError = (breach: CountQuotaBreach): DomainError => {
  if (breach.scope !== 'organization') {
    return new DomainError(
      'QUOTA_EXCEEDED',
      `Quota ${breach.quotaId} exceeded: the project holds its ${breach.limit} ${breach.metric}.`,
      {
        quota_id: breach.quotaId,
        metric: breach.metric,
        limit: breach.limit,
        used: breach.used,
      }
    );
  }
  const refusal = organizationQuotaRefusal({ metric: 'triggers' });
  return new DomainError(
    'QUOTA_EXCEEDED',
    `The organization holds its ${breach.limit} ${breach.metric}.`,
    {
      ...refusal?.meta,
      metric: breach.metric,
      limit: breach.limit,
      used: breach.used,
    },
    relayedAs(refusal)
  );
};

/**
 * The DomainError for a breach — the shared source of the response body across
 * every enforcement point (the request middleware and the token/cost generation
 * gate). Error meta keys are snake_case to match the external REST contract.
 *
 * An `unpriced_usage` refusal is deliberately **not** a 429: waiting for the
 * window to reset changes nothing, so the `Retry-After` contract a 429 carries
 * would be a lie. It reports the unenforceable configuration instead, and omits
 * `resets_at` for the same reason. A `storage_exceeded` refusal follows that
 * precedent for the same reason — a stored total is not a rate.
 */
export const quotaBreachError = (breach: QuotaBreach): DomainError => {
  if (breach.reason === 'count_exceeded') return countError(breach);

  if (breach.reason === 'storage_exceeded') {
    if (breach.scope === 'organization') {
      return organizationStorageError(breach);
    }
    return new DomainError(
      'QUOTA_STORAGE_EXCEEDED',
      `Storage quota ${breach.quotaId} exceeded: the project stores more than its ${breach.limit}-byte limit.`,
      {
        quota_id: breach.quotaId,
        metric: breach.metric,
        limit: breach.limit,
        // What the cap was measured against, so the caller knows how much to
        // remove rather than only that they are over.
        current_bytes: breach.currentBytes,
      }
    );
  }

  if (breach.reason === 'unpriced_usage') {
    return new DomainError(
      'QUOTA_UNENFORCEABLE',
      `Cost quota ${breach.quotaId} cannot be enforced: the current window metered usage but priced none of it.`,
      {
        quota_id: breach.quotaId,
        metric: breach.metric,
        limit: breach.limit,
        window: breach.window,
        // The operator's next action is to price exactly these. Without them
        // the refusal reports that a price is missing but not which.
        unpriced_rows: breach.unpricedRows ?? [],
      }
    );
  }

  if (breach.scope === 'organization') return organizationRunsError(breach);

  return new DomainError(
    'QUOTA_EXCEEDED',
    `Quota exceeded for ${breach.scope}${
      breach.scopeRef ? ` ${breach.scopeRef}` : ''
    }.`,
    {
      quota_id: breach.quotaId,
      metric: breach.metric,
      limit: breach.limit,
      window: breach.window,
      resets_at: breach.resetsAt.toISOString(),
      ...(breach.used === undefined ? {} : { used: breach.used }),
    }
  );
};
