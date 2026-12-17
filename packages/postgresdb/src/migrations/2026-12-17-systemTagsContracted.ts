import { defineMigration, type MigrationContext } from '@ttoss/postgresdb';

import {
  presentTables,
  systemPairs,
  tenantPairs,
  triggerName,
} from './2026-12-17-systemTags';

/**
 * contract-of: 2026-12-17-system-tags
 *
 * Drops the previous release's trigger and its function, moves the `system.*`
 * keys of any row still without `system_tags`, and makes `system_tags`
 * `NOT NULL DEFAULT '{}'`.
 */

const isContracted = async (args: {
  context: MigrationContext;
  table: string;
}) => {
  const rows = await args.context.select<{ is_nullable: string }>({
    sql: `SELECT is_nullable FROM information_schema.columns
           WHERE table_schema = current_schema() AND table_name = $1
             AND column_name = 'system_tags'`,
    values: [args.table],
  });
  return rows[0]?.is_nullable === 'NO';
};

export const systemTagsContracted = defineMigration({
  name: '2026-12-17-system-tags-contracted',
  description:
    'Drops the system_tags_from_previous_release triggers and function; system_tags is NOT NULL DEFAULT {} on every tagged table.',
  isApplied: async (context) => {
    for (const table of await presentTables(context)) {
      if (!(await isContracted({ context, table }))) return false;
    }
    const functions = await context.select({
      sql: `SELECT 1 FROM pg_proc
             WHERE proname = 'system_tags_from_previous_release' LIMIT 1`,
    });
    return functions.length === 0;
  },
  up: async (context) => {
    context.say('dropping the system_tags trigger; system_tags NOT NULL');
    const tables = await presentTables(context);
    // One string: the drops, the backfill and the constraint land together.
    await context.run({
      sql: [
        ...tables.map((table) => {
          return [
            `DROP TRIGGER IF EXISTS ${triggerName(table)} ON ${table};`,
            `UPDATE ${table} SET system_tags = ${systemPairs('tags')},
               tags = ${tenantPairs('tags')}
             WHERE system_tags IS NULL;`,
            `ALTER TABLE ${table} ALTER COLUMN system_tags SET DEFAULT '{}'::jsonb,
               ALTER COLUMN system_tags SET NOT NULL;`,
          ].join('\n');
        }),
        'DROP FUNCTION IF EXISTS system_tags_from_previous_release();',
      ].join('\n'),
    });
  },
});
