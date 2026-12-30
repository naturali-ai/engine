import { defineMigration, type MigrationContext } from '@ttoss/postgresdb';

import { buildIndexConcurrently, validIndexes } from './indexBuild';
import { runGivingWay } from './lockWait';

const TABLE = 'quota_unit_reports';

/** The model's indexes; `sync` finds them by name and builds no second ones. */
const KEY_INDEXES = [
  {
    name: 'quota_unit_reports_project_id_unit_held_key_idx',
    definition: `INDEX ON ${TABLE} (project_id, unit, key)
                   WHERE released_at IS NULL AND key IS NOT NULL`,
  },
  {
    name: 'quota_unit_reports_project_id_unit_key_created_at_idx',
    definition: `INDEX ON ${TABLE} (project_id, unit, key, created_at)
                   WHERE key IS NOT NULL`,
  },
];

const KEY_NAMES = KEY_INDEXES.map(({ name }) => {
  return name;
});

const leftBySync = async (context: MigrationContext) => {
  return !(await context.tableExists({ table: TABLE }));
};

/**
 * The previous release names no `key`: its reports leave the column null, and
 * no index over it is unique or holds such a row.
 */
export const quotaUnitReportKey = defineMigration({
  name: '2026-12-30-quota-unit-report-key',
  description:
    'Adds quota_unit_reports.key and the partial indexes of keyed units, without blocking writes.',
  isApplied: async (context) => {
    if (await leftBySync(context)) return true;
    const valid = await validIndexes({ context, names: KEY_NAMES });
    return valid.size === KEY_NAMES.length;
  },
  up: async (context) => {
    if (await leftBySync(context)) return;
    await runGivingWay({
      context,
      sql: `ALTER TABLE ${TABLE} ADD COLUMN IF NOT EXISTS key varchar(255)`,
    });
    for (const { name, definition } of KEY_INDEXES) {
      await buildIndexConcurrently({ context, name, definition });
    }
  },
});
