import { DomainError } from '../errors';

/**
 * Amounts travel as decimal strings and are stored as integer minor units
 * (`10^-scale` of the unit) in a BIGINT, so no value ever passes through a
 * float.
 */

/** The most decimal places a ledger takes. */
export const LEDGER_MAX_SCALE = 18;

const INT64_MAX = 9223372036854775807n;
const INT64_MIN = -9223372036854775808n;

const DECIMAL = /^(-?)(0|[1-9][0-9]*)(?:\.([0-9]+))?$/;

const refuse = (field: string, message: string): never => {
  throw new DomainError('VALIDATION_FAILED', `${field} ${message}`, {
    field,
  });
};

/** `value`, a decimal string of at most `scale` places, in minor units. */
export const parseLedgerDecimal = (args: {
  value: unknown;
  scale: number;
  field: string;
}): bigint => {
  const { value, scale, field } = args;
  if (typeof value !== 'string') {
    return refuse(field, 'must be a decimal string, such as "12.50".');
  }
  const match = DECIMAL.exec(value);
  if (!match) {
    return refuse(
      field,
      `must be a decimal string, such as "12.50"; got '${value}'.`
    );
  }
  const [, sign, whole, fraction = ''] = match;
  if (fraction.length > scale) {
    return refuse(
      field,
      `has ${fraction.length} decimal places; the ledger's scale is ${scale}.`
    );
  }
  const digits = `${whole}${fraction.padEnd(scale, '0')}`;
  const minor = BigInt(digits) * (sign === '-' ? -1n : 1n);
  if (minor > INT64_MAX || minor < INT64_MIN) {
    return refuse(field, 'is out of range.');
  }
  return minor;
};

/**
 * A non-negative decimal of any precision, such as a meter's `cost_usd`, in
 * minor units rounded up: a charge never rounds to less than was spent.
 */
export const ceilLedgerDecimal = (args: {
  value: string;
  scale: number;
}): bigint => {
  const match = DECIMAL.exec(args.value);
  if (!match || match[1] === '-') {
    throw new Error(`Not a non-negative decimal: '${args.value}'.`);
  }
  const [, , whole, fraction = ''] = match;
  const kept = fraction.slice(0, args.scale).padEnd(args.scale, '0');
  const dropped = fraction.slice(args.scale);
  const minor = BigInt(`${whole}${kept}`);
  return /[1-9]/.test(dropped) ? minor + 1n : minor;
};

/** A transfer's amount: a decimal string above zero. */
export const parseTransferAmount = (args: {
  value: unknown;
  scale: number;
  field?: string;
}): bigint => {
  const field = args.field ?? 'amount';
  const minor = parseLedgerDecimal({ ...args, field });
  if (minor <= 0n) return refuse(field, 'must be greater than zero.');
  return minor;
};

/** Minor units as the decimal string the wire carries, `scale` places. */
export const formatLedgerAmount = (args: {
  minor: bigint | string;
  scale: number;
}): string => {
  const minor = BigInt(args.minor);
  const negative = minor < 0n;
  const digits = (negative ? -minor : minor)
    .toString()
    .padStart(args.scale + 1, '0');
  const whole = digits.slice(0, digits.length - args.scale);
  const fraction = digits.slice(digits.length - args.scale);
  return `${negative ? '-' : ''}${whole}${args.scale > 0 ? `.${fraction}` : ''}`;
};

/** The exact product of two non-negative decimal strings, as a decimal string. */
export const multiplyLedgerDecimals = (args: {
  value: string;
  factor: string;
}): string => {
  const parts = [args.value, args.factor].map((text) => {
    const match = DECIMAL.exec(text);
    if (!match || match[1] === '-') {
      throw new Error(`Not a non-negative decimal: '${text}'.`);
    }
    const [, , whole, fraction = ''] = match;
    return { digits: BigInt(`${whole}${fraction}`), places: fraction.length };
  });
  const places = parts[0].places + parts[1].places;
  const product = (parts[0].digits * parts[1].digits)
    .toString()
    .padStart(places + 1, '0');
  const whole = product.slice(0, product.length - places);
  return places > 0
    ? `${whole}.${product.slice(product.length - places)}`
    : whole;
};
