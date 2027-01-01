/**
 * The quota write-shape: the scope/metric/mode vocabulary and the create-time
 * rules over it.
 *
 * Kept in its own module (like `quotaWindows.ts` and `quotaImmutability.ts`) so
 * the rules have one home and `quotas.ts` can re-export them: the REST route
 * and the formation module must never drift apart on what a valid quota is.
 */

import { validateMeterType } from './quotaMeterScope';
import { validateOnUnpriced } from './quotaPricingPosture';
import { validateProviderSelector } from './quotaProviderSelector';
import {
  validateQuotaCountSearches,
  validateQuotaPerKey,
  validateQuotaUnit,
} from './quotaUnitShape';
import { QUOTA_WINDOWS, STOCK_QUOTA_WINDOW } from './quotaWindows';

export const QUOTA_SCOPES = [
  'project',
  'api_key',
  'agent',
  'actor',
  'actor_group',
  'organization',
  'ai_provider',
] as const;
export const QUOTA_METRICS = [
  'requests',
  'tokens',
  'cost_usd',
  'storage_bytes',
  'runs',
  'triggers',
  'channels',
  'units',
] as const;
export const QUOTA_MODES = ['enforce', 'monitor'] as const;

/**
 * The metrics that measure a **stock** rather than a flow. A flow accumulates
 * inside a window and empties when it rolls; a stock is what the project holds
 * right now, so it carries `window: 'current'` and none of the window math.
 * `units` is either: its quota's window says which.
 */
export const QUOTA_STOCK_METRICS = [
  'storage_bytes',
  'triggers',
  'channels',
] as const;

/** The stock metrics that count records (`quotaRecordCount.ts`). */
const RECORD_COUNT_METRICS = [
  'triggers',
  'channels',
] as const satisfies readonly (typeof QUOTA_STOCK_METRICS)[number][];

export type RecordCountMetric = (typeof RECORD_COUNT_METRICS)[number];

export type QuotaScope = (typeof QUOTA_SCOPES)[number];
export type QuotaMetric = (typeof QUOTA_METRICS)[number];
export type QuotaMode = (typeof QUOTA_MODES)[number];

export const isOneOf = <T extends readonly string[]>(
  values: T,
  value: unknown
): value is T[number] => {
  return (
    typeof value === 'string' && (values as readonly string[]).includes(value)
  );
};

export const isRecordCountMetric = (
  metric: string
): metric is RecordCountMetric => {
  return isOneOf(RECORD_COUNT_METRICS, metric);
};

export const isStockMetric = (metric: QuotaMetric): boolean => {
  return (QUOTA_STOCK_METRICS as readonly string[]).includes(metric);
};

/**
 * `limit` must be a number > 0. For every metric but `cost_usd` it must be a
 * positive integer — requests, tokens, bytes, runs and records are counted in whole
 * units; fractional limits are valid only for money.
 */
export const validateQuotaLimit = (args: {
  metric: QuotaMetric;
  limit: unknown;
}): string | null => {
  const value =
    typeof args.limit === 'number'
      ? args.limit
      : typeof args.limit === 'string' && args.limit.trim() !== ''
        ? Number(args.limit)
        : NaN;
  if (!Number.isFinite(value) || value <= 0) {
    return 'limit must be a number greater than 0.';
  }
  if (args.metric !== 'cost_usd' && !Number.isInteger(value)) {
    return `limit must be a positive integer for metric "${args.metric}".`;
  }
  return null;
};

/**
 * The scopes each metric can actually be enforced for. A combination outside
 * this table is rejected at create time rather than stored as a silent no-op:
 * enforcement aggregates real attribution, so a cap it cannot aggregate would
 * look healthy through the API while protecting nothing.
 *
 * - `requests` is counted by the request middleware, which sees the API key and
 *   the project — but not the agent or end user behind the call, so `agent`,
 *   `actor` and `actor_group` are excluded. `organization` counts each project
 *   of the organization apart (`countsEachProject`).
 * - `tokens` / `cost_usd` aggregate the usage meter, which carries project,
 *   agent, end-user (actor) and actor-group attribution — but no API-key attribution, so
 *   `api_key` is excluded.
 * - `cost_usd` also sums an organization's projects, and one provider
 *   (`ai_provider`), which the meter records on every model call.
 * - `storage_bytes` reads the storage snapshot, which measures each
 *   **project** and nothing narrower: a stored byte carries no agent, actor or
 *   api-key attribution. `organization` sums the snapshots of the
 *   organization's projects.
 * - `runs` counts the usage meter's generations and tool executions, and with
 *   `count_searches` its knowledge searches, which carry project attribution; `organization` sums the organization's
 *   projects.
 * - `triggers` counts the trigger records of the project, or of every project
 *   of the organization.
 * - `channels` counts the active channels of the same two.
 * - `units` counts what the app reports, each report naming its actor, its
 *   group, both or neither.
 *
 * Widening a row here is backward-compatible; narrowing one is not.
 */
const SCOPES_BY_METRIC: Record<QuotaMetric, readonly QuotaScope[]> = {
  requests: ['project', 'api_key', 'organization'],
  tokens: ['project', 'agent', 'actor', 'actor_group'],
  cost_usd: [
    'project',
    'agent',
    'actor',
    'actor_group',
    'organization',
    'ai_provider',
  ],
  storage_bytes: ['project', 'organization'],
  runs: ['project', 'organization'],
  triggers: ['project', 'organization'],
  channels: ['project', 'organization'],
  units: ['project', 'actor', 'actor_group'],
};

/** The organization metrics whose breach is found in a project's work, and recorded there. */
const ORGANIZATION_MONITORED_METRICS = ['requests', 'runs', 'cost_usd'];

/**
 * An organization's `requests` quota holds one count per project instead of one
 * for them all, so it has no single usage and no single fired window.
 */
export const countsEachProject = (args: {
  scope: string;
  metric: string;
}): boolean => {
  return args.scope === 'organization' && args.metric === 'requests';
};

/**
 * Every quota may `enforce`. An organization's is `monitor` only where a
 * project's work crosses it, the project its breach is recorded in; a record
 * count records no breach anywhere.
 */
export const validateQuotaMode = (args: {
  scope: string;
  metric: string;
  mode: QuotaMode;
}): string | null => {
  if (args.mode === 'enforce') return null;
  if (isRecordCountMetric(args.metric)) {
    return `mode must be "enforce" for metric "${args.metric}".`;
  }
  return args.scope === 'organization' &&
    !ORGANIZATION_MONITORED_METRICS.includes(args.metric)
    ? `mode must be "enforce" for scope "organization" and metric "${args.metric}".`
    : null;
};

/**
 * The `window` rule, fail-closed in both directions. A windowed stock quota
 * would never be evaluated (nothing keys a counter or a window start off a
 * footprint), and `current` on a flow metric names no window to aggregate over
 * — either one stored is a cap that reads healthy through the API while
 * enforcing nothing, which is exactly what `SCOPES_BY_METRIC` above exists to
 * make unrepresentable. `units` takes both: a report is released, so the units
 * held now can be counted as well as those of a window.
 */
const validateQuotaWindow = (args: {
  metric: QuotaMetric;
  window: unknown;
}): string | null => {
  if (isStockMetric(args.metric)) {
    return args.window === STOCK_QUOTA_WINDOW
      ? null
      : `window must be "${STOCK_QUOTA_WINDOW}" for metric "${args.metric}", which caps a stored total rather than a windowed one.`;
  }
  const windows: readonly string[] =
    args.metric === 'units'
      ? [...QUOTA_WINDOWS, STOCK_QUOTA_WINDOW]
      : QUOTA_WINDOWS;
  return isOneOf(windows, args.window)
    ? null
    : `window must be one of ${windows.join(' / ')} for metric "${args.metric}".`;
};

/** The fields only one metric takes. */
const validateMetricFields = (args: {
  metric: QuotaMetric;
  onUnpriced: unknown;
  meterType: unknown;
  unit: unknown;
  perKey: unknown;
  countSearches: unknown;
}): string | null => {
  return (
    validateOnUnpriced(args) ??
    validateMeterType(args) ??
    validateQuotaUnit(args) ??
    validateQuotaPerKey(args) ??
    validateQuotaCountSearches(args)
  );
};

/**
 * Validates the immutable shape of a quota at create time. Returns a message on
 * the first problem, or `null` when valid. Pure — shared as the single source of
 * truth for the create/update rules.
 */
export const validateQuotaShape = (args: {
  scope: unknown;
  metric: unknown;
  window: unknown;
  mode: unknown;
  limit: unknown;
  onUnpriced?: unknown;
  meterType?: unknown;
  unit?: unknown;
  perKey?: unknown;
  countSearches?: unknown;
  providerSystemTags?: unknown;
  excludeProviderSystemTags?: unknown;
}): string | null => {
  if (!isOneOf(QUOTA_SCOPES, args.scope)) {
    return `scope must be one of ${QUOTA_SCOPES.join(' / ')}.`;
  }
  if (!isOneOf(QUOTA_METRICS, args.metric)) {
    return `metric must be one of ${QUOTA_METRICS.join(' / ')}.`;
  }
  const windowError = validateQuotaWindow({
    metric: args.metric,
    window: args.window,
  });
  if (windowError) return windowError;
  if (!isOneOf(QUOTA_MODES, args.mode)) {
    return `mode must be one of ${QUOTA_MODES.join(' / ')}.`;
  }
  if (!SCOPES_BY_METRIC[args.metric].includes(args.scope)) {
    return `scope "${args.scope}" is not valid for metric "${args.metric}".`;
  }
  const modeError = validateQuotaMode({
    scope: args.scope,
    metric: args.metric,
    mode: args.mode,
  });
  if (modeError) return modeError;
  const { metric, onUnpriced, meterType, unit, perKey, countSearches } = args;
  const metricFieldError = validateMetricFields({
    metric,
    onUnpriced,
    meterType,
    unit,
    perKey,
    countSearches,
  });
  if (metricFieldError) return metricFieldError;
  const selectorError = validateProviderSelector({
    scope: args.scope,
    metric: args.metric,
    providerSystemTags: args.providerSystemTags,
    excludeProviderSystemTags: args.excludeProviderSystemTags,
  });
  if (selectorError) return selectorError;
  return validateQuotaLimit({ metric: args.metric, limit: args.limit });
};
