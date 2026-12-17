import { defineMigration, type MigrationContext } from '@ttoss/postgresdb';

import { GRANT_COLUMNS } from './grantColumns';

/** Every table whose rows carry a `tags` bag; `sync` adds the column where absent. */
export const SYSTEM_TAGGED_TABLES = [
  'actors',
  'collection_items',
  'conversations',
  'documents',
  'files',
  'memories',
  'memory_stores',
  'sessions',
] as const;

const PREFIX = 'system.';

/** The `system.*` pairs of `bag`, unprefixed; `{}` when it holds none. */
export const systemPairs = (bag: string) => {
  return `COALESCE((SELECT jsonb_object_agg(substr(key, ${PREFIX.length + 1}), value)
    FROM jsonb_each(${bag}::jsonb) WHERE key LIKE '${PREFIX}%'), '{}'::jsonb)`;
};

/** `bag` without its `system.*` pairs; `NULL` stays `NULL`. */
export const tenantPairs = (bag: string) => {
  return `CASE WHEN ${bag} IS NULL THEN NULL ELSE COALESCE((SELECT jsonb_object_agg(key, value)
    FROM jsonb_each(${bag}::jsonb) WHERE key NOT LIKE '${PREFIX}%'), '{}'::jsonb) END`;
};

/**
 * The previous release writes provenance as `system.*` keys in `tags` and
 * never names `system_tags`, so a row it inserts arrives with `system_tags`
 * `NULL`. This release always writes `system_tags`, so a `system.*` key in
 * its `tags` is a tenant's own and stays.
 */
const FROM_PREVIOUS_RELEASE = `CREATE OR REPLACE FUNCTION system_tags_from_previous_release() RETURNS trigger AS $$
BEGIN
  IF NEW.system_tags IS NULL THEN
    NEW.system_tags := ${systemPairs('NEW.tags')};
    NEW.tags := ${tenantPairs('NEW.tags')};
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;`;

export const triggerName = (table: string) => {
  return `${table}_system_tags_from_previous_release`;
};

const OLD_CONDITION = '"iam:ResourceTag/system.';
const NEW_CONDITION = '"iam:SystemTag/';

export const presentTables = async (context: MigrationContext) => {
  const present: string[] = [];
  for (const table of SYSTEM_TAGGED_TABLES) {
    if (
      (await context.tableExists({ table })) &&
      (await context.columnExists({ table, column: 'tags' }))
    ) {
      present.push(table);
    }
  }
  return present;
};

const presentGrantColumns = async (context: MigrationContext) => {
  const present: typeof GRANT_COLUMNS = [];
  for (const entry of GRANT_COLUMNS) {
    if (
      (await context.tableExists({ table: entry.table })) &&
      (await context.columnExists(entry))
    ) {
      present.push(entry);
    }
  }
  return present;
};

/**
 * Expand: the platform's provenance keys (`system.conversation`, `.actor`,
 * `.agent`, `.role`) move from `tags` into a `system_tags` bag beside it,
 * unprefixed, and stored policy conditions on them read `iam:SystemTag/<x>`.
 * A trigger moves the keys of a row the previous release inserts. The
 * contract drops the trigger, reruns the row move and makes `system_tags`
 * `NOT NULL`.
 */
export const systemTags = defineMigration({
  name: '2026-12-17-system-tags',
  description:
    'system_tags (jsonb) on every tagged table, backfilled with the system.* keys moved out of tags; stored iam:ResourceTag/system.<x> conditions become iam:SystemTag/<x>.',
  isApplied: async (context) => {
    for (const table of await presentTables(context)) {
      if (!(await context.columnExists({ table, column: 'system_tags' }))) {
        return false;
      }
    }
    for (const { table, column } of await presentGrantColumns(context)) {
      const rows = await context.select({
        sql: `SELECT 1 FROM ${table}
               WHERE strpos(${column}::text, '${OLD_CONDITION}') > 0 LIMIT 1`,
      });
      if (rows.length > 0) return false;
    }
    return true;
  },
  up: async (context) => {
    context.say('moving system.* tag keys into system_tags');
    const tables = await presentTables(context);
    const grants = await presentGrantColumns(context);
    // One string: columns, backfill, triggers and conditions land together.
    await context.run({
      sql: [
        FROM_PREVIOUS_RELEASE,
        ...tables.map((table) => {
          return [
            `ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS system_tags jsonb;`,
            `UPDATE ${table} SET system_tags = ${systemPairs('tags')},
               tags = ${tenantPairs('tags')}
             WHERE system_tags IS NULL;`,
            `DROP TRIGGER IF EXISTS ${triggerName(table)} ON ${table};`,
            `CREATE TRIGGER ${triggerName(table)} BEFORE INSERT ON ${table}
               FOR EACH ROW EXECUTE FUNCTION system_tags_from_previous_release();`,
          ].join('\n');
        }),
        ...grants.map(({ table, column }) => {
          return `UPDATE ${table}
             SET ${column} = replace(${column}::text, '${OLD_CONDITION}', '${NEW_CONDITION}')::json
             WHERE strpos(${column}::text, '${OLD_CONDITION}') > 0;`;
        }),
      ].join('\n'),
    });
  },
});
