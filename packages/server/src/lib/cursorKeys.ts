/** A sort-key value as a cursor carries it. */
export type CursorValue = string | number | boolean | { d: string };

/**
 * The model a list reads, as Sequelize describes its columns. Structural, like
 * `ColumnedModel` in `usageRecordFootprint.ts`.
 */
export type KeyedModel = {
  getAttributes: () => Record<string, { type?: unknown }>;
};

/** The kind of value a cursor carries for a column. */
type KeyKind = 'date' | 'string' | 'integer';

// The column types lists sort by; a new one needs its kind here.
const KINDS: Record<string, KeyKind> = {
  DATE: 'date',
  STRING: 'string',
  INTEGER: 'integer',
};

/** The kind of `value`, or `undefined` for one no column holds. */
export const cursorValueKind = (value: CursorValue): KeyKind | undefined => {
  if (typeof value === 'object') return 'date';
  if (typeof value === 'string') return 'string';
  return Number.isInteger(value) ? 'integer' : undefined;
};

/**
 * The kind of each sort column, in order. A column the model does not declare,
 * or of a type `KINDS` does not name, has none, so every cursor is refused on
 * it: its list could not tell a forged key from one it issued.
 */
export const sortKeyKinds = (args: {
  model: KeyedModel;
  columns: string[];
}): Array<KeyKind | undefined> => {
  const attributes = args.model.getAttributes();
  return args.columns.map((column) => {
    const type: unknown = Object(attributes[column]).type;
    return KINDS[String(Reflect.get(Object(type), 'key'))];
  });
};
