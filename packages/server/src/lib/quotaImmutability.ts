/**
 * Which quota fields are fixed at creation, and the rule that enforces it.
 *
 * Kept in its own module (like `quotaWindows.ts`) so the rule has one home and
 * `quotas.ts` can re-export it: the REST route and the formation module must
 * never drift apart on what "immutable" means.
 */

import {
  canonicalSelector,
  type ProviderTagSelector,
} from './quotaProviderSelector';

const isSelector = (value: unknown): value is ProviderTagSelector => {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
};

/**
 * The fields fixed at creation. `limit`, `mode`, `on_unpriced` and
 * `count_searches` are the only mutable ones: a
 * quota's identity is `(project, scope, scope_ref, metric, unit, per_key,
 * window, meter_type)` plus its provider selector (`SELECTOR_FIELDS`), and its window
 * counters are keyed to that identity, so changing any of it in place would
 * silently re-point live counters at what is really a different cap.
 * `PATCH /quotas/{id}` accepts only the mutable ones, so this is also exactly
 * the set the REST contract treats as immutable.
 */
export const QUOTA_IMMUTABLE_FIELDS = [
  'scope',
  'scopeRef',
  'metric',
  'window',
  'meterType',
  'unit',
  'perKey',
] as const;

/** The selector half of a quota's identity, compared by value. */
const SELECTOR_FIELDS = {
  providerSystemTags: 'provider_system_tags',
  excludeProviderSystemTags: 'exclude_provider_system_tags',
} as const;

/** The selector half: a declared selector must list what the stored one lists. */
const validateSelectorFields = (args: {
  next: Partial<Record<keyof typeof SELECTOR_FIELDS, unknown>>;
  current: Partial<
    Record<keyof typeof SELECTOR_FIELDS, ProviderTagSelector | null>
  >;
}): string | null => {
  for (const [field, wireName] of Object.entries(SELECTOR_FIELDS) as Array<
    [keyof typeof SELECTOR_FIELDS, string]
  >) {
    const next = args.next[field];
    if (next === undefined) continue;
    const declared = isSelector(next) ? next : null;
    if (
      canonicalSelector(declared) !== canonicalSelector(args.current[field])
    ) {
      return `${wireName} is immutable and cannot be changed after creation. Replace the quota instead.`;
    }
  }
  return null;
};

const WIRE_NAMES: Record<(typeof QUOTA_IMMUTABLE_FIELDS)[number], string> = {
  scope: 'scope',
  scopeRef: 'scope_ref',
  metric: 'metric',
  window: 'window',
  meterType: 'meter_type',
  unit: 'unit',
  perKey: 'per_key',
};

// `null` is a materially different scope_ref than `""` (see the per-actor
// tests in quotas.test.ts), so it must render as the word "null" rather than
// collapsing into an empty-quoted string in the error message.
const display = (value: string | boolean | null): string => {
  return value === null ? 'null' : `"${value}"`;
};

/**
 * Rejects an attempt to change an immutable field, returning the message on the
 * first offender or `null` when the update is allowed.
 *
 * Callers may restate the current value — formation templates always carry
 * `scope`/`metric`/`window` because they are required on create — so only a
 * *different* value is an error. A field left `undefined` ("not supplied") is
 * always allowed, which keeps a template that simply omits the nullable
 * `scope_ref` from reading as an attempt to clear it.
 */
export const validateQuotaImmutableFields = (args: {
  next: {
    scope?: unknown;
    scopeRef?: unknown;
    metric?: unknown;
    window?: unknown;
    meterType?: unknown;
    unit?: unknown;
    perKey?: unknown;
    providerSystemTags?: unknown;
    excludeProviderSystemTags?: unknown;
  };
  current: {
    scope: string;
    scopeRef: string | null;
    metric: string;
    window: string;
    meterType: string | null;
    unit: string | null;
    perKey: boolean;
    providerSystemTags?: ProviderTagSelector | null;
    excludeProviderSystemTags?: ProviderTagSelector | null;
  };
}): string | null => {
  const selectorError = validateSelectorFields(args);
  if (selectorError) return selectorError;
  for (const field of QUOTA_IMMUTABLE_FIELDS) {
    const next = args.next[field];
    if (next === undefined) continue;

    // A null `scope_ref` ("all entities of this scope type") is a materially
    // different cap from a specific ref, so an explicit null disagreeing with
    // the stored value is still a change. Normalized strings keep null-vs-null
    // equal without special-casing each direction.
    const nextValue = next === null ? '' : String(next);
    const currentValue = String(args.current[field] ?? '');
    if (nextValue !== currentValue) {
      const nextDisplay = next === null ? null : String(next);
      const currentDisplay = args.current[field];
      return (
        `${WIRE_NAMES[field]} is immutable and cannot be changed after ` +
        `creation (declared ${display(nextDisplay)}, current ` +
        `${display(currentDisplay)}). Replace the quota instead.`
      );
    }
  }
  return null;
};
