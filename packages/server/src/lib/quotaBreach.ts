/**
 * What a breached quota is, and the response it becomes.
 *
 * Kept in its own module (like `quotaShape.ts` and `quotaWindows.ts`) so the
 * two enforcement families — the windowed evaluators in `quotaEnforcement.ts`
 * and the stock cap in `quotaStorage.ts` — share one breach vocabulary and one
 * error body without one importing the other.
 */

import {
  DomainError,
  organizationQuotaRefusal,
  type OrganizationRefusalMetric,
  relayedRefusal,
} from '../errors';
import type { UnpricedRow } from './costEnforceability';
import type { RecordCountMetric } from './quotaShape';
import {
  type HeldQuota,
  isSubscriptionQuota,
  type SubscriptionQuota,
} from './quotaTerms';
import {
  type QuotaWindow,
  retryAfterSeconds,
  STOCK_QUOTA_WINDOW,
  windowResetsAt,
} from './quotaWindows';

/**
 * Why the quota refused the work.
 *
 * `limit_exceeded` is the ordinary case: the window aggregate reached the cap.
 * `unpriced_usage` is a `cost_usd` cap the platform cannot evaluate at all —
 * the window metered usage and priced none of it, so the aggregate is 0 no
 * matter what was actually spent. `storage_exceeded` is a stock cap: the
 * project's stored footprint is already over the byte limit, so what clears it
 * is deleting content.
 *
 * The three are not interchangeable, and what clears each is what separates
 * them: the first when the window rolls, the second when pricing is
 * configured, the third only when the corpus shrinks.
 */
export type QuotaBreachReason =
  'limit_exceeded' | 'unpriced_usage' | 'storage_exceeded';

/** What states the breached quota: its own record, or a plan. */
type BreachSource =
  { quotaId: string } | { subscription: SubscriptionQuota['subscription'] };

const quotaSource = (quota: HeldQuota): BreachSource => {
  return isSubscriptionQuota(quota)
    ? { subscription: quota.subscription }
    : { quotaId: quota.publicId };
};

/** The quota's own id, or the subscription and plan that state it. */
const sourceMeta = (source: BreachSource): Record<string, string> => {
  return 'quotaId' in source
    ? { quota_id: source.quotaId }
    : {
        subscription_id: source.subscription.publicId,
        plan_id: source.subscription.planPublicId,
      };
};

const sourceLabel = (source: BreachSource): string => {
  return 'quotaId' in source
    ? `quota ${source.quotaId}`
    : `quota of subscription ${source.subscription.publicId}`;
};

/** The attribution every breach carries, whatever kind of cap raised it. */
type BreachedQuota = {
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
  source: BreachSource;
  reason: 'limit_exceeded' | 'unpriced_usage';
  resetsAt: Date;
  retryAfter: number;
  /** Populated only on an `unpriced_usage` breach — the rows to price. */
  unpricedRows?: UnpricedRow[];
  /** The window's measured value, where the cap reports it. */
  used?: number;
  /** The unit a `units` cap counts. */
  unit?: string;
  /** The `key` a `per_key` cap is breached for. */
  key?: string;
};

/** Whose quota it is, and what it caps. */
const quotaAttribution = (quota: HeldQuota) => {
  return {
    source: quotaSource(quota),
    scope: quota.scope,
    scopeRef: quota.scopeRef,
    metric: quota.metric,
    window: quota.window,
    limit: Number(quota.limit),
  };
};

/** The breach of a windowed quota, its reset read from the quota's window. */
export const windowedBreach = (args: {
  quota: HeldQuota;
  now: Date;
  reason: WindowedQuotaBreach['reason'];
}): WindowedQuotaBreach => {
  const { quota, now } = args;
  const resetsAt = windowResetsAt({ window: quota.window as QuotaWindow, now });
  return {
    ...quotaAttribution(quota),
    ...(quota.unit === null ? {} : { unit: quota.unit }),
    resetsAt,
    retryAfter: retryAfterSeconds({ resetsAt, now }),
    reason: args.reason,
  };
};

/** A windowed quota whose window holds `used`, at or past its limit. */
export const limitBreach = (args: {
  quota: HeldQuota;
  used: number;
  now: Date;
}): WindowedQuotaBreach => {
  return {
    ...windowedBreach({ ...args, reason: 'limit_exceeded' }),
    used: args.used,
  };
};

/** A breach of a stock cap: no window, no retry, and a footprint to report. */
type StorageQuotaBreach = BreachedQuota & {
  quotaId: string;
  reason: 'storage_exceeded';
  currentBytes: number;
};

/** A breach of a record count: no window either, and the count it read. */
export type CountQuotaBreach = BreachedQuota & {
  quotaId: string;
  reason: 'count_exceeded';
  metric: RecordCountMetric;
  used: number;
};

/** A breach of what a subscriber holds: a release clears it, never a window. */
type HeldUnitsBreach = BreachedQuota & {
  source: BreachSource;
  reason: 'units_held';
  unit: string | null;
  key?: string;
  used: number;
};

export type UnitQuotaBreach = WindowedQuotaBreach | HeldUnitsBreach;

/** The breach of a `units` quota, of what is held or of what a window counts. */
export const unitBreach = (args: {
  quota: HeldQuota;
  used: number;
  now: Date;
  /** The `key` of the units refused. */
  key: string | null;
}): UnitQuotaBreach => {
  const { quota, used } = args;
  const key = quota.perKey && args.key !== null ? { key: args.key } : {};
  if (quota.window !== STOCK_QUOTA_WINDOW) {
    return { ...limitBreach(args), ...key };
  }
  return {
    ...key,
    ...quotaAttribution(quota),
    reason: 'units_held',
    unit: quota.unit,
    used,
  };
};

export type QuotaBreach =
  UnitQuotaBreach | StorageQuotaBreach | CountQuotaBreach;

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
    relayedRefusal(refusal)
  );
};

/** The windowed metrics an organization's quota caps, and what a breach says. */
const ORGANIZATION_WINDOWED_MESSAGES = {
  requests: (limit: number) => {
    return `The project has made its ${limit} requests for this window.`;
  },
  runs: (limit: number) => {
    return `The organization has used its ${limit} runs for this window.`;
  },
  cost_usd: (limit: number) => {
    return `The organization has spent its ${limit} USD for this window.`;
  },
} as const satisfies Partial<
  Record<OrganizationRefusalMetric, (limit: number) => string>
>;

type OrganizationWindowedMetric = keyof typeof ORGANIZATION_WINDOWED_MESSAGES;

const isOrganizationWindowedMetric = (
  metric: string
): metric is OrganizationWindowedMetric => {
  return Object.hasOwn(ORGANIZATION_WINDOWED_MESSAGES, metric);
};

/**
 * An organization's requests, runs or cost breach: the deployment's registered
 * refusal when it registers one, else `QUOTA_EXCEEDED`. It names no quota
 * either.
 */
const organizationWindowedError = (
  breach: WindowedQuotaBreach
): DomainError => {
  const { metric } = breach;
  if (!isOrganizationWindowedMetric(metric)) {
    throw new Error(`No organization refusal for metric "${metric}".`);
  }
  const refusal = organizationQuotaRefusal({ metric });
  return new DomainError(
    'QUOTA_EXCEEDED',
    ORGANIZATION_WINDOWED_MESSAGES[metric](breach.limit),
    {
      ...refusal?.meta,
      metric,
      limit: breach.limit,
      used: breach.used ?? breach.limit,
      window: breach.window,
      resets_at: breach.resetsAt.toISOString(),
    },
    relayedRefusal(refusal)
  );
};

/**
 * A record-count breach: `QUOTA_EXCEEDED` without `resets_at`, so no
 * `Retry-After`. An organization's is the deployment's registered refusal
 * when it registers one, and names no quota.
 */
const countError = (breach: CountQuotaBreach): DomainError => {
  const used = {
    metric: breach.metric,
    limit: breach.limit,
    used: breach.used,
  };
  if (breach.scope === 'organization') {
    const refusal = organizationQuotaRefusal({ metric: breach.metric });
    return new DomainError(
      'QUOTA_EXCEEDED',
      `The organization has its ${breach.limit} ${breach.metric}.`,
      { ...refusal?.meta, ...used },
      relayedRefusal(refusal)
    );
  }
  return new DomainError(
    'QUOTA_EXCEEDED',
    `Quota ${breach.quotaId} exceeded: the project has its ${breach.limit} ${breach.metric}.`,
    { quota_id: breach.quotaId, window: breach.window, ...used }
  );
};

/**
 * A cost cap over a window it priced none of. An organization's names no
 * quota, which no project's credential can read.
 */
const unpricedError = (breach: WindowedQuotaBreach): DomainError => {
  const organization = breach.scope === 'organization';
  return new DomainError(
    'QUOTA_UNENFORCEABLE',
    `${
      organization
        ? "The organization's cost quota"
        : `Cost ${sourceLabel(breach.source)}`
    } cannot be enforced: the current window metered usage but priced none of it.`,
    {
      ...(organization ? {} : sourceMeta(breach.source)),
      metric: breach.metric,
      limit: breach.limit,
      window: breach.window,
      // The operator's next action is to price exactly these. Without them
      // the refusal reports that a price is missing but not which.
      unpriced_rows: breach.unpricedRows ?? [],
    }
  );
};

/** The unit a breached quota counts, and the key when it counts one alone. */
const unitMeta = (breach: {
  unit?: string | null;
  key?: string;
}): Record<string, unknown> => {
  return {
    ...(breach.unit === undefined ? {} : { unit: breach.unit }),
    ...(breach.key === undefined ? {} : { key: breach.key }),
  };
};

/** `QUOTA_EXCEEDED` without `resets_at`, so no `Retry-After`. */
const heldUnitsError = (breach: HeldUnitsBreach): DomainError => {
  const { metric, unit, key, limit, window, used } = breach;
  return new DomainError(
    'QUOTA_EXCEEDED',
    `Quota exceeded for ${breach.scope}${
      breach.scopeRef ? ` ${breach.scopeRef}` : ''
    }: ${used} '${unit}' held${
      key === undefined ? '' : ` of key '${key}'`
    }, of at most ${limit}.`,
    {
      ...sourceMeta(breach.source),
      metric,
      limit,
      window,
      ...unitMeta(breach),
      used,
    }
  );
};

/** A release or holdings that would take back an event a window counts. */
export const windowedUnitError = (quota: HeldQuota): DomainError => {
  const source = quotaSource(quota);
  return new DomainError(
    'QUOTA_UNIT_WINDOWED',
    `The unit '${quota.unit}' is counted over '${quota.window}' by ${sourceLabel(source)}: what a window counted is not given back.`,
    { ...sourceMeta(source), unit: quota.unit, window: quota.window }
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
  if (breach.reason === 'units_held') return heldUnitsError(breach);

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

  if (breach.reason === 'unpriced_usage') return unpricedError(breach);

  if (breach.scope === 'organization') {
    return organizationWindowedError(breach);
  }

  return new DomainError(
    'QUOTA_EXCEEDED',
    `Quota exceeded for ${breach.scope}${
      breach.scopeRef ? ` ${breach.scopeRef}` : ''
    }.`,
    {
      ...sourceMeta(breach.source),
      metric: breach.metric,
      limit: breach.limit,
      window: breach.window,
      resets_at: breach.resetsAt.toISOString(),
      ...unitMeta(breach),
      ...(breach.used === undefined ? {} : { used: breach.used }),
    }
  );
};
