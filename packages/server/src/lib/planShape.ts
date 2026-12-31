import { DomainError } from '../errors';
import { isPlainObject } from './plainObject';
import { resolveOnUnpriced } from './quotaPricingPosture';
import { validateQuotaShape } from './quotaShape';

/** The states of a subscription a plan answers for, each one stated. */
export const PLAN_STATES = ['active', 'past_due', 'ended'] as const;

export type PlanState = (typeof PLAN_STATES)[number];

/** Whoever subscribes; a plan's quota is one either of them can be held to. */
const SUBSCRIBER_SCOPES = ['actor', 'actor_group'] as const;

const MAX_GRACE_PERIOD_SECONDS = 2 ** 31 - 1;

const refuse = (args: { field: string; message: string }): DomainError => {
  return new DomainError('VALIDATION_FAILED', args.message, {
    field: args.field,
  });
};

const optionalString = (value: unknown): string | null => {
  return typeof value === 'string' ? value : null;
};

const readQuota = (args: { quota: unknown; field: string }) => {
  const { field } = args;
  if (!isPlainObject(args.quota)) {
    throw refuse({ field, message: `${field} must be an object.` });
  }
  const { quota } = args;
  const mode = quota.mode ?? 'enforce';
  for (const scope of SUBSCRIBER_SCOPES) {
    const problem = validateQuotaShape({
      scope,
      metric: quota.metric,
      window: quota.window,
      mode,
      limit: quota.limit,
      onUnpriced: quota.on_unpriced,
      meterType: quota.meter_type,
      unit: quota.unit,
      perKey: quota.per_key,
    });
    if (problem) throw refuse({ field, message: `${field}: ${problem}` });
  }
  return {
    metric: String(quota.metric),
    unit: optionalString(quota.unit),
    // Stored only when true, so a plan written without it says the same.
    ...(quota.per_key === true ? { per_key: true } : {}),
    window: String(quota.window),
    limit: Number(quota.limit),
    mode: String(mode),
    on_unpriced:
      quota.metric === 'cost_usd' ? resolveOnUnpriced(quota.on_unpriced) : null,
    meter_type: optionalString(quota.meter_type),
  };
};

export type PlanQuota = ReturnType<typeof readQuota>;

/**
 * Two caps measuring one thing over one window are one cap, stated twice. A
 * subscription stores what it fired under it, so only a `per_key` quota's
 * carries the fifth part.
 */
export const planQuotaIdentity = (
  quota: Pick<
    PlanQuota,
    'metric' | 'unit' | 'per_key' | 'window' | 'meter_type'
  >
): string => {
  return JSON.stringify([
    quota.metric,
    quota.unit,
    quota.window,
    quota.meter_type,
    ...(quota.per_key ? ['per_key'] : []),
  ]);
};

const readQuotas = (args: { value: unknown; field: string }): PlanQuota[] => {
  const { value, field } = args;
  if (!Array.isArray(value)) {
    throw refuse({
      field,
      message: `${field} must be a list of quotas; an empty one limits nothing.`,
    });
  }
  const quotas = value.map((quota: unknown, index) => {
    return readQuota({ quota, field: `${field}.${index}` });
  });
  if (new Set(quotas.map(planQuotaIdentity)).size !== quotas.length) {
    throw refuse({
      field,
      message: `${field} names one metric, unit, per_key, window and meter_type twice.`,
    });
  }
  return quotas;
};

export type PlanStateTerms = {
  quotas: PlanQuota[];
  policyIds: string[];
  features: string[];
};

const readPolicyIds = (args: { value: unknown; field: string }): string[] => {
  const { value, field } = args;
  const valid =
    Array.isArray(value) &&
    value.every((id): id is string => {
      return typeof id === 'string' && id.length > 0;
    });
  if (!valid) {
    throw refuse({
      field,
      message: `${field} must be a list of policy ids; an empty one forbids nothing.`,
    });
  }
  return value;
};

const FEATURE_KEY = /^[a-z][a-z0-9_]{0,63}$/;

const MAX_FEATURES = 100;

/** The features a state lists; one that states none has none. */
const readFeatures = (args: { value: unknown; field: string }): string[] => {
  const { value = [], field } = args;
  const valid =
    Array.isArray(value) &&
    value.length <= MAX_FEATURES &&
    value.every((key): key is string => {
      return typeof key === 'string' && FEATURE_KEY.test(key);
    });
  if (!valid) {
    throw refuse({
      field,
      message: `${field} must be a list of at most ${MAX_FEATURES} feature keys, each of lowercase letters, digits and underscores, starting with a letter, of at most 64 characters.`,
    });
  }
  if (new Set(value).size !== value.length) {
    throw refuse({ field, message: `${field} names one feature twice.` });
  }
  return value;
};

/**
 * The terms each state sent names. A write states the quotas and policies of a
 * state, so one that limits or forbids nothing says so. `every` refuses a
 * missing state.
 */
export const readPlanStates = (args: {
  states: unknown;
  every: boolean;
}): Partial<Record<PlanState, PlanStateTerms>> => {
  const { states } = args;
  if (!isPlainObject(states)) {
    throw refuse({ field: 'states', message: 'states must be an object.' });
  }
  const read: Partial<Record<PlanState, PlanStateTerms>> = {};
  for (const state of PLAN_STATES) {
    const terms = states[state];
    const field = `states.${state}`;
    if (terms === undefined && !args.every) continue;
    if (!isPlainObject(terms)) {
      throw refuse({ field, message: `${field} must be an object.` });
    }
    read[state] = {
      quotas: readQuotas({ value: terms.quotas, field: `${field}.quotas` }),
      policyIds: readPolicyIds({
        value: terms.policy_ids,
        field: `${field}.policy_ids`,
      }),
      features: readFeatures({
        value: terms.features,
        field: `${field}.features`,
      }),
    };
  }
  return read;
};

export const readPlanName = (name: unknown): string => {
  if (typeof name !== 'string' || !name.trim()) {
    throw refuse({ field: 'name', message: 'name must not be empty.' });
  }
  return name;
};

export const readGracePeriod = (value: unknown): number => {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > MAX_GRACE_PERIOD_SECONDS
  ) {
    throw refuse({
      field: 'grace_period_seconds',
      message: `grace_period_seconds must be an integer from 0 to ${MAX_GRACE_PERIOD_SECONDS}.`,
    });
  }
  return value;
};
