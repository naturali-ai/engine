import type { Context } from 'src/Context';
import { DomainError } from 'src/errors';

/** How many ids one `ids` filter names at most. */
export const LIST_IDS_MAX = 100;

/**
 * A repeatable query parameter naming resources by id, at most `max` of them.
 * An empty value is refused as `parseEnumListQuery` refuses it.
 */
export const parseIdListQuery = (args: {
  ctx: Context;
  name: string;
  max: number;
}): string[] | undefined => {
  const raw = args.ctx.query[args.name];
  if (raw === undefined) return undefined;
  const values = Array.isArray(raw) ? raw : [raw];
  if (values.length > args.max || values.includes('')) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `\`${args.name}\` takes 1 to ${args.max} non-empty ids — ` +
        `received ${values.length}`,
      { parameter: args.name, max: args.max }
    );
  }
  return [...new Set(values)];
};
