/**
 * The `unit` of a `units` quota and of the reports it counts: the name an app
 * gives one of its own events, such as `case`. `per_key` holds each `key` the
 * reports name to the limit apart.
 */

const UNIT_NAME = /^[a-z][a-z0-9_]{0,63}$/;

export const validateUnitName = (unit: unknown): string | null => {
  return typeof unit === 'string' && UNIT_NAME.test(unit)
    ? null
    : 'unit must be a name of lowercase letters, digits and underscores, starting with a letter, of at most 64 characters.';
};

/** A `units` quota names its unit; one stored without it would count nothing. */
export const validateQuotaUnit = (args: {
  metric: string;
  unit: unknown;
}): string | null => {
  if (args.metric === 'units') return validateUnitName(args.unit);
  return args.unit === undefined || args.unit === null
    ? null
    : 'unit only applies to metric "units".';
};

export const validateQuotaPerKey = (args: {
  metric: string;
  perKey: unknown;
}): string | null => {
  const { metric, perKey = false } = args;
  if (typeof perKey !== 'boolean') return 'per_key must be a boolean.';
  return perKey && metric !== 'units'
    ? 'per_key only applies to metric "units".'
    : null;
};
