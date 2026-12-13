import type { MigrationContext } from '@ttoss/postgresdb';

import { AUTHORITY_TABLES } from './srnRewriteRows';

/** Every stored column that holds policy statements. */
export const GRANT_COLUMNS = [
  { table: 'policies', column: 'document' },
  { table: 'formations', column: 'template' },
  { table: 'formation_resources', column: 'last_applied_properties' },
  ...AUTHORITY_TABLES.map((table) => {
    return { table, column: 'authority' };
  }),
];

export type PendingGrant = { table: string; id: unknown; value: unknown };

/** The rows whose stored statements `rewrite` changes, with their new value. */
export const pendingGrantRewrites = async (args: {
  context: MigrationContext;
  /** A text every row the rewrite can change holds, to skip the rest. */
  needle: string;
  rewrite: (value: unknown) => unknown;
}): Promise<PendingGrant[]> => {
  const { context } = args;
  const pending: PendingGrant[] = [];
  for (const { table, column } of GRANT_COLUMNS) {
    if (
      !(await context.tableExists({ table })) ||
      !(await context.columnExists({ table, column }))
    ) {
      continue;
    }
    const rows = await context.select<{ id: unknown; text: string }>({
      sql: `SELECT id, ${column}::text AS text FROM ${table}
            WHERE strpos(${column}::text, $1) > 0 ORDER BY id`,
      values: [args.needle],
    });
    for (const row of rows) {
      const before: unknown = JSON.parse(row.text);
      const value = args.rewrite(before);
      if (JSON.stringify(value) !== JSON.stringify(before)) {
        pending.push({ table, id: row.id, value });
      }
    }
  }
  return pending;
};

/** Writes every pending rewrite in one statement, so no row is left behind. */
export const writeGrantRewrites = async (args: {
  context: MigrationContext;
  pending: PendingGrant[];
}): Promise<void> => {
  const { context, pending } = args;
  if (pending.length === 0) return;
  const touched = GRANT_COLUMNS.filter(({ table }) => {
    return pending.some((row) => {
      return row.table === table;
    });
  });
  const updates = touched.map(({ table, column }, index) => {
    return `u${index} AS (UPDATE ${table} t SET ${column} = i.value::json
      FROM input i WHERE i.tbl = '${table}' AND t.id::text = i.id RETURNING 1)`;
  });
  await context.run({
    sql: `WITH input AS (
        SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(tbl text, id text, value text)
      ), ${updates.join(', ')} SELECT 1`,
    values: [
      JSON.stringify(
        pending.map(({ table, id, value }) => {
          return { tbl: table, id: String(id), value: JSON.stringify(value) };
        })
      ),
    ],
  });
};
