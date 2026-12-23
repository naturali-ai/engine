import {
  MetadataError,
  type MetadataFilter,
  type MetadataFilterOptions,
  parseMetadataFilter,
  readMetadataFilter,
  type Scalar,
} from '@ttoss/metadata';
import { toMetadataWhere } from '@ttoss/metadata-postgresdb';
import { Op } from '@ttoss/postgresdb';

import { DomainError } from '../errors';

/**
 * A structured question about a JSON field, such as a `metadata` bag. Its
 * grammar, meaning and compilation are `@ttoss/metadata`'s; this module binds
 * them to the engine's errors and queries.
 */
export type StructuredFilter = MetadataFilter;

const refusing = <T>(read: () => T): T => {
  try {
    return read();
  } catch (error) {
    if (!(error instanceof MetadataError)) throw error;
    throw new DomainError(
      'VALIDATION_FAILED',
      `${error.message}.`,
      error.field === undefined ? undefined : { field: error.field }
    );
  }
};

/**
 * Reads the filter as a request body carries it: a JSON object, whose values
 * already say what type they are.
 *
 * @param name the request field carrying the filter, named in refusals.
 */
export const readStructuredFilter = (args: {
  name: string;
  value: unknown;
  limits?: Pick<MetadataFilterOptions, 'maxConditions' | 'maxDepth'>;
}): StructuredFilter | undefined => {
  return refusing(() => {
    return readMetadataFilter(args.value, { ...args.limits, name: args.name });
  });
};

/** Reads the same filter from a query string, where it travels as JSON. */
export const readStructuredQuery = (args: {
  name: string;
  query: Record<string, string | string[] | undefined>;
}): StructuredFilter | undefined => {
  const { name } = args;
  const raw = args.query[name];
  if (Array.isArray(raw)) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `${name} is one JSON object, not a repeated parameter.`
    );
  }
  return refusing(() => {
    return parseMetadataFilter(raw, { name });
  });
};

/** Whether a filter narrows anything: an empty one matches every row. */
export const hasStructuredFilter = (
  filter: StructuredFilter | undefined
): filter is StructuredFilter => {
  return (
    filter !== undefined &&
    !(filter.kind === 'and' && filter.filters.length === 0)
  );
};

/**
 * JSONB containment: the bag holds every requested pair with exactly that
 * value, read as it is stored. `?tags=` matches through it; the attribute is
 * named rather than qualified, so Sequelize resolves it against the model the
 * query is rooted at.
 */
export const containment = (args: {
  attribute: string;
  bag: Record<string, Scalar>;
}): Record<string, Record<symbol, Record<string, Scalar>>> => {
  return { [args.attribute]: { [Op.contains]: args.bag } };
};

/**
 * ANDs compiled fragments — either bag's — into a where a caller is already
 * building.
 *
 * Appends rather than assigns: a compiled IAM policy lands under the same
 * `Op.and`, and replacing it would drop the constraint that decides which rows
 * the caller may see at all.
 */
export const applyFilterWhere = (args: {
  where: Record<string, unknown>;
  fragments: unknown[];
}): void => {
  if (args.fragments.length === 0) return;
  const existing = Reflect.get(args.where, Op.and);
  const present = Array.isArray(existing)
    ? existing
    : existing === undefined
      ? []
      : [existing];
  Reflect.set(args.where, Op.and, [...present, ...args.fragments]);
};

/**
 * The where-fragments a filter compiles to, to be ANDed into the query the
 * caller is already building.
 *
 * @param column the `jsonb` column filtered, qualified by the alias its query
 *   roots the row at (`Document.metadata`).
 */
export const compileStructuredWhere = (args: {
  filter: StructuredFilter | undefined;
  column: string;
}): unknown[] => {
  return hasStructuredFilter(args.filter)
    ? [toMetadataWhere({ filter: args.filter, column: args.column })]
    : [];
};
