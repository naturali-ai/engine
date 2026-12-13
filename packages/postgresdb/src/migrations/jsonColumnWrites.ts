import type { MigrationContext } from '@ttoss/postgresdb';

/** Writes `rows` as `{ id, ...columns }` JSON values onto `table`, at once. */
export const updateJsonColumns = async (args: {
  context: MigrationContext;
  table: string;
  columns: string[];
  rows: Array<Record<string, unknown>>;
}): Promise<void> => {
  if (args.rows.length === 0) return;
  const sets = args.columns.map((column) => {
    return `${column} = NULLIF(i.v->>'${column}', 'null')::json`;
  });
  await args.context.run({
    sql: `UPDATE ${args.table} t SET ${sets.join(', ')}
            FROM (SELECT (e->>'id')::int AS id, e AS v
                    FROM jsonb_array_elements($1::jsonb) e) i
           WHERE t.id = i.id`,
    values: [
      JSON.stringify(
        args.rows.map((row) => {
          return Object.fromEntries(
            Object.entries(row).map(([key, value]) => {
              return [key, key === 'id' ? value : JSON.stringify(value)];
            })
          );
        })
      ),
    ],
  });
};
