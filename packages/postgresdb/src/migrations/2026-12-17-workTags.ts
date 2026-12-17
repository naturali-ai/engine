import { defineMigration, type MigrationContext } from '@ttoss/postgresdb';

/** The tables that take a `tags` bag and a `system_tags` bag. */
export const WORK_TAGGED_TABLES = ['workflows', 'tasks'] as const;

const WORK_TAG_COLUMNS = ['tags', 'system_tags'] as const;

const presentTables = async (context: MigrationContext) => {
  const present: string[] = [];
  for (const table of WORK_TAGGED_TABLES) {
    if (await context.tableExists({ table })) present.push(table);
  }
  return present;
};

const indexNameFor = (args: { table: string; column: string }) => {
  return `${args.table}_${args.column}_gin_idx`;
};

/**
 * `tags` and `system_tags` (`jsonb NOT NULL DEFAULT '{}'`) on workflows and
 * tasks, each GIN-indexed with `jsonb_path_ops` for containment. The default
 * fills existing rows and every row the previous release inserts without
 * naming the columns, so no row is rewritten.
 */
export const workTags = defineMigration({
  name: '2026-12-17-work-tags',
  description:
    "tags and system_tags (jsonb NOT NULL DEFAULT '{}', GIN jsonb_path_ops) on workflows and tasks.",
  isApplied: async (context) => {
    const built = await context.select<{ indexname: string }>({
      sql: `SELECT indexname FROM pg_indexes
              WHERE schemaname = current_schema()
                AND indexname LIKE '%_tags_gin_idx'`,
    });
    const names = new Set(
      built.map((index) => {
        return index.indexname;
      })
    );
    for (const table of await presentTables(context)) {
      for (const column of WORK_TAG_COLUMNS) {
        if (!(await context.columnExists({ table, column }))) return false;
        if (!names.has(indexNameFor({ table, column }))) return false;
      }
    }
    return true;
  },
  up: async (context) => {
    context.say('adding tags and system_tags to workflows and tasks');
    const tables = await presentTables(context);
    if (tables.length === 0) return;
    await context.run({
      sql: tables
        .flatMap((table) => {
          return WORK_TAG_COLUMNS.map((column) => {
            return `ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${column} jsonb NOT NULL DEFAULT '{}'::jsonb;
CREATE INDEX IF NOT EXISTS ${indexNameFor({ table, column })} ON ${table} USING gin (${column} jsonb_path_ops);`;
          });
        })
        .join('\n'),
    });
  },
});
