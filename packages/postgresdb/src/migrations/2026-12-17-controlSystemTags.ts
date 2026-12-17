import { defineMigration, type MigrationContext } from '@ttoss/postgresdb';

/** The tables that take `system_tags` without a `tags` bag beside it. */
export const CONTROL_SYSTEM_TAGGED_TABLES = [
  'formations',
  'ingestion_rules',
  'policies',
] as const;

const presentTables = async (context: MigrationContext) => {
  const present: string[] = [];
  for (const table of CONTROL_SYSTEM_TAGGED_TABLES) {
    if (await context.tableExists({ table })) present.push(table);
  }
  return present;
};

/**
 * `system_tags` (`jsonb NOT NULL DEFAULT '{}'`) on formations, ingestion rules
 * and policies. The default fills existing rows and every row the previous
 * release inserts without naming the column, so no row is rewritten.
 */
export const controlSystemTags = defineMigration({
  name: '2026-12-17-control-system-tags',
  description:
    "system_tags (jsonb NOT NULL DEFAULT '{}') on formations, ingestion_rules and policies.",
  isApplied: async (context) => {
    for (const table of await presentTables(context)) {
      if (!(await context.columnExists({ table, column: 'system_tags' }))) {
        return false;
      }
    }
    return true;
  },
  up: async (context) => {
    context.say('adding system_tags to formations, ingestion_rules, policies');
    const tables = await presentTables(context);
    if (tables.length === 0) return;
    await context.run({
      sql: tables
        .map((table) => {
          return `ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS system_tags jsonb NOT NULL DEFAULT '{}'::jsonb;`;
        })
        .join('\n'),
    });
  },
});
