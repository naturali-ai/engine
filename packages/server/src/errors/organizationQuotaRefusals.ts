/**
 * The refusal an organization's quota or spend binding answers with, as a
 * deployment registers it in the IAM registrations file
 * (`organization_storage_refusal`, `organization_requests_refusal`,
 * `organization_runs_refusal`, `organization_cost_refusal`, `organization_triggers_refusal`,
 * `organization_channels_refusal`, `organization_wallet_refusal`,
 * `organization_spend_limit_refusal`):
 * `{ code, status, hint, meta? }`. Unregistered, a storage breach is
 * `409 QUOTA_STORAGE_EXCEEDED`, a requests, runs, cost, triggers or channels
 * breach `429 QUOTA_EXCEEDED`, an unpayable spend
 * `402 SPEND_UNPAYABLE` and a reached monthly limit `429 SPEND_LIMIT_REACHED`.
 */
import { ERROR_CODES } from './codes';

const CODE_PATTERN = /^[A-Z][A-Z0-9_]*$/;

/** Keys the breach writes itself; a registered `meta` never overrides them. */
const BREACH_META_KEYS = ['used', 'limit', 'metric', 'balance', 'min_balance'];

/** The registrations file key each organization metric's refusal is read from. */
export const ORGANIZATION_REFUSAL_KEYS = {
  storage_bytes: 'organization_storage_refusal',
  requests: 'organization_requests_refusal',
  runs: 'organization_runs_refusal',
  cost_usd: 'organization_cost_refusal',
  triggers: 'organization_triggers_refusal',
  channels: 'organization_channels_refusal',
  wallet: 'organization_wallet_refusal',
  spend_limit: 'organization_spend_limit_refusal',
} as const;

export type OrganizationRefusalMetric = keyof typeof ORGANIZATION_REFUSAL_KEYS;

export type OrganizationQuotaRefusal = {
  code: string;
  status: number;
  hint: string;
  meta: Readonly<Record<string, string>>;
};

export type OrganizationQuotaRefusals = Readonly<
  Record<OrganizationRefusalMetric, OrganizationQuotaRefusal | null>
>;

const NONE: OrganizationQuotaRefusals = {
  storage_bytes: null,
  requests: null,
  runs: null,
  cost_usd: null,
  triggers: null,
  channels: null,
  wallet: null,
  spend_limit: null,
};

let registered: OrganizationQuotaRefusals = NONE;

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
};

const parseMeta = (meta: unknown): Record<string, string> | string => {
  if (meta === undefined) return {};
  if (!isRecord(meta)) return '.meta must be an object';
  for (const [key, value] of Object.entries(meta)) {
    if (/[A-Z]/.test(key) || BREACH_META_KEYS.includes(key)) {
      return `.meta key '${key}' must be snake_case and not one of ${BREACH_META_KEYS.join(', ')}`;
    }
    if (typeof value !== 'string') return `.meta.${key} must be a string`;
  }
  return meta as Record<string, string>;
};

const isClientStatus = (status: unknown): status is number => {
  return (
    Number.isInteger(status) && Number(status) >= 400 && Number(status) <= 499
  );
};

const parseEntry = (
  entry: Record<string, unknown>
): OrganizationQuotaRefusal | string => {
  const { code, status, hint } = entry;
  if (typeof code !== 'string' || !CODE_PATTERN.test(code)) {
    return `.code must match ${CODE_PATTERN.source}`;
  }
  if (Object.hasOwn(ERROR_CODES, code)) {
    return `.code '${code}' is already defined`;
  }
  if (!isClientStatus(status)) {
    return '.status must be an integer from 400 to 499';
  }
  if (typeof hint !== 'string' || hint.trim() === '') {
    return '.hint must be a non-empty string';
  }
  const meta = parseMeta(entry.meta);
  if (typeof meta === 'string') return meta;
  return { code, status, hint, meta };
};

const parseRefusal = (args: {
  config: unknown;
  source: string;
  key: string;
}): OrganizationQuotaRefusal | null => {
  const entry = isRecord(args.config) ? args.config[args.key] : undefined;
  if (entry === undefined) return null;
  const parsed = isRecord(entry) ? parseEntry(entry) : ' must be an object';
  if (typeof parsed === 'string') {
    throw new Error(
      `Invalid organization quota refusal (${args.source}): ${args.key}${parsed}`
    );
  }
  return parsed;
};

/**
 * Every organization metric's refusal. Throws on any key that is not absent
 * or one `{ code, status, hint, meta? }`.
 */
export const parseOrganizationQuotaRefusals = (args: {
  config: unknown;
  source: string;
}): OrganizationQuotaRefusals => {
  return {
    storage_bytes: parseRefusal({
      ...args,
      key: ORGANIZATION_REFUSAL_KEYS.storage_bytes,
    }),
    requests: parseRefusal({
      ...args,
      key: ORGANIZATION_REFUSAL_KEYS.requests,
    }),
    runs: parseRefusal({ ...args, key: ORGANIZATION_REFUSAL_KEYS.runs }),
    cost_usd: parseRefusal({
      ...args,
      key: ORGANIZATION_REFUSAL_KEYS.cost_usd,
    }),
    triggers: parseRefusal({
      ...args,
      key: ORGANIZATION_REFUSAL_KEYS.triggers,
    }),
    channels: parseRefusal({
      ...args,
      key: ORGANIZATION_REFUSAL_KEYS.channels,
    }),
    wallet: parseRefusal({ ...args, key: ORGANIZATION_REFUSAL_KEYS.wallet }),
    spend_limit: parseRefusal({
      ...args,
      key: ORGANIZATION_REFUSAL_KEYS.spend_limit,
    }),
  };
};

/** Called once at boot, and by tests; replaces what was registered. */
export const declareOrganizationQuotaRefusals = (args: {
  refusals: Partial<OrganizationQuotaRefusals>;
}): void => {
  registered = { ...NONE, ...args.refusals };
};

export const organizationQuotaRefusal = (args: {
  metric: OrganizationRefusalMetric;
}): OrganizationQuotaRefusal | null => {
  return registered[args.metric];
};

/** The registered refusal as a relayed wire code, when one is registered. */
export const relayedRefusal = (refusal: OrganizationQuotaRefusal | null) => {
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
