/** A sort-key value as a cursor carries it. */
export type CursorValue = string | number | boolean | { d: string };

/**
 * The model a list reads, as Sequelize describes its columns. Structural, like
 * `ColumnedModel` in `usageRecordFootprint.ts`.
 */
export type KeyedModel = {
  name: string;
  getAttributes: () => Record<string, { type?: unknown }>;
};

/** Whether a cursor value can stand for a row's value in one column. */
type KeyCheck = (value: CursorValue) => boolean;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NUMERIC = /^-?\d+(\.\d+)?$/;

const isDate: KeyCheck = (value) => {
  return typeof value === 'object';
};
const isString: KeyCheck = (value) => {
  return typeof value === 'string';
};
const isNumber: KeyCheck = (value) => {
  return typeof value === 'number' && Number.isFinite(value);
};
// `pg` answers `bigint` and `numeric` as strings.
const isNumeric: KeyCheck = (value) => {
  return isNumber(value) || (typeof value === 'string' && NUMERIC.test(value));
};
const isBoolean: KeyCheck = (value) => {
  return typeof value === 'boolean';
};
const isUuid: KeyCheck = (value) => {
  return typeof value === 'string' && UUID.test(value);
};

const CHECKS: Record<string, KeyCheck> = {
  DATE: isDate,
  DATEONLY: isString,
  STRING: isString,
  TEXT: isString,
  CITEXT: isString,
  CHAR: isString,
  UUID: isUuid,
  INTEGER: isNumber,
  SMALLINT: isNumber,
  FLOAT: isNumber,
  REAL: isNumber,
  'DOUBLE PRECISION': isNumber,
  BIGINT: isNumeric,
  DECIMAL: isNumeric,
  BOOLEAN: isBoolean,
};

const checkFor = (type: unknown): KeyCheck | undefined => {
  if (typeof type !== 'object' || type === null) return undefined;
  const key: unknown = Reflect.get(type, 'key');
  if (key === 'ENUM') {
    const values: unknown = Reflect.get(type, 'values');
    return (value) => {
      return Array.isArray(values) && values.includes(value);
    };
  }
  return typeof key === 'string' ? CHECKS[key] : undefined;
};

/**
 * One check per sort column, in order. A column the model does not declare,
 * or of a type no check answers, throws: a list sorting by it could not tell
 * a forged cursor from one it issued.
 */
export const sortKeyChecks = (args: {
  model: KeyedModel;
  columns: string[];
}): KeyCheck[] => {
  const attributes = args.model.getAttributes();
  return args.columns.map((column) => {
    const check = checkFor(attributes[column]?.type);
    if (!check) {
      throw new Error(
        `paginatedList: ${args.model.name}.${column} is no sort column a cursor can carry`
      );
    }
    return check;
  });
};
