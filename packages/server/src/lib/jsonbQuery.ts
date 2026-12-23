import { Sequelize } from '@ttoss/postgresdb';

/**
 * A `jsonb_*` function over a `JSON` or `JSONB` column. `JSON` keeps the
 * caller's key order but has no such function, so the column is cast to
 * `jsonb`, a no-op on a `JSONB` one. Column roles:
 * `packages/postgresdb/README.md`.
 */
export const jsonbFn = (args: {
  fn: 'extract_path';
  /** A column Sequelize quotes and qualifies. */
  column: string;
  params: string[];
}): ReturnType<typeof Sequelize.fn> => {
  return Sequelize.fn(
    `jsonb_${args.fn}`,
    Sequelize.cast(Sequelize.col(args.column), 'jsonb'),
    ...args.params
  );
};
