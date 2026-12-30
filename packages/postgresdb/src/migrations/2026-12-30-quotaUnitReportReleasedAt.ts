import { defineMigration, type MigrationContext } from '@ttoss/postgresdb';

import { buildIndexConcurrently, validIndexes } from './indexBuild';
import {
  dropIndexConcurrently,
  dropIndexStatement,
  existingIndexes,
} from './indexDrop';
import { runGivingWay } from './lockWait';

const TABLE = 'quota_unit_reports';

/** One row per key, released or not: it would refuse a released key's reuse. */
const EVERY_KEY = 'quota_unit_reports_project_id_idempotency_key_unique';

/** The model's indexes; `sync` finds them by name and builds no second ones. */
const HELD_INDEXES = [
  {
    name: 'quota_unit_reports_project_id_held_idempotency_key_unique',
    definition: `UNIQUE INDEX ON ${TABLE} (project_id, idempotency_key)
                   WHERE released_at IS NULL`,
  },
  {
    name: 'quota_unit_reports_project_id_unit_held_actor_public_id_idx',
    definition: `INDEX ON ${TABLE} (project_id, unit, actor_public_id)
                   WHERE released_at IS NULL`,
  },
  {
    name: 'quota_unit_reports_project_id_unit_held_actor_group_id_idx',
    definition: `INDEX ON ${TABLE} (project_id, unit, actor_group_public_id)
                   WHERE released_at IS NULL`,
  },
];

const HELD_NAMES = HELD_INDEXES.map(({ name }) => {
  return name;
});

const leftBySync = async (context: MigrationContext) => {
  return !(await context.tableExists({ table: TABLE }));
};

const DROP_ATTEMPTS = 20;

/** Fails when the index stays: a run that recorded it would never drop it. */
const dropEveryKey = async (context: MigrationContext) => {
  if (context.dryRun) {
    context.say(`would run ${dropIndexStatement(EVERY_KEY)}`);
    return;
  }
  let failure: string | undefined;
  for (let attempt = 1; attempt <= DROP_ATTEMPTS; attempt += 1) {
    failure = await dropIndexConcurrently({ context, name: EVERY_KEY });
    if (!failure) return;
    context.say(`${EVERY_KEY} not dropped: ${failure}`);
  }
  throw new Error(`${EVERY_KEY} could not be dropped: ${failure}`);
};

/**
 * The previous release writes unreleased rows only, and serializes them per
 * project, so it needs neither the column nor the index over every key.
 */
export const quotaUnitReportReleasedAt = defineMigration({
  name: '2026-12-30-quota-unit-report-released-at',
  description:
    'Adds quota_unit_reports.released_at and the partial indexes of unreleased units, and makes an idempotency key unique among them only, without blocking writes.',
  isApplied: async (context) => {
    if (await leftBySync(context)) return true;
    const valid = await validIndexes({ context, names: HELD_NAMES });
    if (valid.size < HELD_NAMES.length) return false;
    return (await existingIndexes({ context, names: [EVERY_KEY] })).size === 0;
  },
  up: async (context) => {
    if (await leftBySync(context)) return;
    await runGivingWay({
      context,
      sql: `ALTER TABLE ${TABLE} ADD COLUMN IF NOT EXISTS released_at timestamptz`,
    });
    for (const { name, definition } of HELD_INDEXES) {
      await buildIndexConcurrently({ context, name, definition });
    }
    await dropEveryKey(context);
  },
});
