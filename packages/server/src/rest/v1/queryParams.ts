import type { Context } from 'src/Context';
import { DomainError } from 'src/errors';
import { FILTER_NONE } from 'src/lib/nullableFilter';

/**
 * A repeatable query parameter's values, checked against the enum the column
 * holds.
 *
 * Fail-closed on every value, empty string included: an unset client-side
 * variable interpolates to nothing, and answering `?status=` with the whole
 * listing hands back the full scan a status filter exists to avoid.
 */
export const parseEnumListQuery = <T extends string>(args: {
  ctx: Context;
  name: string;
  allowed: readonly T[];
}): T[] | undefined => {
  const raw = args.ctx.query[args.name];
  if (raw === undefined) return undefined;

  const allowed: readonly string[] = args.allowed;
  const isAllowed = (value: string): value is T => {
    return allowed.includes(value);
  };
  const values = Array.isArray(raw) ? raw : [raw];
  const unknown = values.filter((value) => {
    return !isAllowed(value);
  });
  if (unknown.length > 0) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `\`${args.name}\` accepts only ${args.allowed.join(', ')} — ` +
        `received ${unknown
          .map((v) => {
            return `'${v}'`;
          })
          .join(', ')}`,
      { parameter: args.name, allowed: [...args.allowed], invalid: unknown }
    );
  }

  return [...new Set(values.filter(isAllowed))];
};

/**
 * `parseEnumListQuery` for a nullable column: {@link FILTER_NONE} asks for the
 * rows holding `null`, a value they really hold, so it is a value of the filter.
 */
export const parseNullableEnumListQuery = <T extends string>(args: {
  ctx: Context;
  name: string;
  allowed: readonly T[];
}): (T | null)[] | undefined => {
  return parseEnumListQuery<T | typeof FILTER_NONE>({
    ctx: args.ctx,
    name: args.name,
    allowed: [...args.allowed, FILTER_NONE],
  })?.map((value) => {
    return value === FILTER_NONE ? null : value;
  });
};

/**
 * A single-valued query parameter, checked against the enum the column holds.
 * Refused as `parseEnumListQuery` refuses, and also when repeated: the filter
 * names one value, and keeping either would silently drop the other.
 */
export const parseEnumQuery = <T extends string>(args: {
  ctx: Context;
  name: string;
  allowed: readonly T[];
}): T | undefined => {
  const values = parseEnumListQuery(args);
  if (values === undefined) return undefined;
  if (values.length > 1) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `\`${args.name}\` takes one value — received ${values.length}`,
      { parameter: args.name, allowed: [...args.allowed] }
    );
  }
  return values[0];
};

/** A query parameter that takes one string; repeated, it is refused rather than dropped. */
export const parseStringQuery = (args: {
  ctx: Context;
  name: string;
}): string | undefined => {
  const value = args.ctx.query[args.name];
  if (Array.isArray(value)) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `\`${args.name}\` takes one value — received ${value.length}`,
      { parameter: args.name }
    );
  }
  return value;
};

/**
 * The time of an ISO 8601 date, or `null`. `Date` reads 30 February as a day of
 * March, and the database keeps the years 1 to 9999.
 */
const readDate = (value: string): Date | null => {
  const [day = ''] = /^\d{4}-\d{2}-\d{2}/.exec(value) ?? [];
  const date = new Date(value);
  const midnight = new Date(day);
  if (Number.isNaN(date.getTime() + midnight.getTime())) return null;
  const year = date.getUTCFullYear();
  const isDay = midnight.toISOString().startsWith(day);
  return isDay && year >= 1 && year <= 9999 ? date : null;
};

/**
 * One end of a time-range filter (`from`, `to`, `expires_to`), as a `Date`.
 *
 * Absent is not invalid: an unsupplied bound is simply not applied. A supplied
 * unparseable one throws — it must never widen a query into "every row"
 * without the caller knowing.
 */
export const parseDateQuery = (args: {
  ctx: Context;
  name: string;
}): Date | undefined => {
  const value = args.ctx.query[args.name];
  if (Array.isArray(value)) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `'${args.name}' is one bound and takes one value.`,
      { parameter: args.name }
    );
  }
  if (value === undefined || value.length === 0) return undefined;
  const date = readDate(value);
  if (!date) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `'${args.name}' is not a valid ISO 8601 date: '${value}'.`,
      { parameter: args.name }
    );
  }
  return date;
};

export const oneQueryValue = (
  ctx: Context,
  name: string
): string | undefined => {
  const value = ctx.query[name];
  if (Array.isArray(value)) {
    throw new DomainError('VALIDATION_FAILED', `${name} must be one value.`, {
      field: name,
    });
  }
  return value;
};
