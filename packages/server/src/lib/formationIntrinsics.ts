/**
 * The intrinsics a formation template value may be written as: an object of
 * one key, `ref`, `srn`, `param`, `sub` or `ref_attr`, whose value is a
 * string. The SDK ships this file verbatim, so it imports nothing.
 */
export const INTRINSIC_KINDS = [
  'ref',
  'srn',
  'param',
  'sub',
  'ref_attr',
] as const;

export type IntrinsicKind = (typeof INTRINSIC_KINDS)[number];

/** The intrinsic written with key `K`. */
export type IntrinsicExpression<K extends IntrinsicKind> = { [P in K]: string };

export type RefExpression = IntrinsicExpression<'ref'>;

/** The SRN of a resource the template declares. */
export type SrnExpression = IntrinsicExpression<'srn'>;

export type ParamExpression = IntrinsicExpression<'param'>;

export type SubExpression = IntrinsicExpression<'sub'>;

export type RefAttrExpression = IntrinsicExpression<'ref_attr'>;

/** A value a deploy substitutes before the resource is created. */
export type FormationExpression = {
  [K in IntrinsicKind]: IntrinsicExpression<K>;
}[IntrinsicKind];

const isIntrinsicKind = (key: string): key is IntrinsicKind => {
  return (INTRINSIC_KINDS as readonly string[]).includes(key);
};

/** The intrinsic `value` is written as, or `null` for a literal. */
export const intrinsicKind = (value: unknown): IntrinsicKind | null => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const entries = Object.entries(value);
  if (entries.length !== 1) return null;
  const [key, inner] = entries[0];
  return isIntrinsicKind(key) && typeof inner === 'string' ? key : null;
};

export const isFormationExpression = (
  value: unknown
): value is FormationExpression => {
  return intrinsicKind(value) !== null;
};
