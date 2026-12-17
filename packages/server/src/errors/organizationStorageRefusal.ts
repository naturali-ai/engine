/**
 * The refusal an organization's `storage_bytes` quota answers with, as a
 * deployment registers it: `organization_storage_refusal` in the IAM
 * registrations file, `{ code, status, hint, meta? }`. Unregistered, the breach
 * is `409 QUOTA_STORAGE_EXCEEDED`.
 */
import { ERROR_CODES } from './codes';

const CODE_PATTERN = /^[A-Z][A-Z0-9_]*$/;

/** Keys the breach writes itself; a registered `meta` never overrides them. */
const BREACH_META_KEYS = ['used', 'limit', 'metric'];

export type OrganizationStorageRefusal = {
  code: string;
  status: number;
  hint: string;
  meta: Readonly<Record<string, string>>;
};

let registered: OrganizationStorageRefusal | null = null;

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
): OrganizationStorageRefusal | string => {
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

/** Throws on anything but an absent key or one `{ code, status, hint, meta? }`. */
export const parseOrganizationStorageRefusal = (args: {
  config: unknown;
  source: string;
}): OrganizationStorageRefusal | null => {
  const entry = isRecord(args.config)
    ? args.config.organization_storage_refusal
    : undefined;
  if (entry === undefined) return null;
  const parsed = isRecord(entry) ? parseEntry(entry) : ' must be an object';
  if (typeof parsed === 'string') {
    throw new Error(
      `Invalid organization storage refusal (${args.source}): organization_storage_refusal${parsed}`
    );
  }
  return parsed;
};

/** Called once at boot, and by tests; replaces what was registered. */
export const declareOrganizationStorageRefusal = (args: {
  refusal: OrganizationStorageRefusal | null;
}): void => {
  registered = args.refusal;
};

export const organizationStorageRefusal =
  (): OrganizationStorageRefusal | null => {
    return registered;
  };
