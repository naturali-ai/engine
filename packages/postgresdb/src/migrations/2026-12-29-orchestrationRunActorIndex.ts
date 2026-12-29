import { defineMigration, type MigrationContext } from '@ttoss/postgresdb';

import { buildIndexConcurrently, validIndexes } from './indexBuild';
import { runGivingWay } from './lockWait';

/** The model's index and key; `sync` finds them by name and adds neither. */
const INDEX = 'orchestration_runs_actor_id_idx';
const FOREIGN_KEY = 'orchestration_runs_actor_id_fkey';

const indexable = (context: MigrationContext) => {
  return context.tableExists({ table: 'orchestration_runs' });
};

const foreignKey = async (context: MigrationContext) => {
  const [row] = await context.select<{ validated: boolean }>({
    sql: `SELECT convalidated AS validated FROM pg_constraint
           WHERE conname = $1 AND conrelid = 'orchestration_runs'::regclass`,
    values: [FOREIGN_KEY],
  });
  return row;
};

/**
 * The column, its key and its index, added here rather than by `sync`, whose
 * `CREATE INDEX` and `ADD FOREIGN KEY` hold the writers of
 * `orchestration_runs` for a pass over its rows. `sync` adds no key to a
 * column that exists, so this adds it.
 */
export const orchestrationRunActorIndex = defineMigration({
  name: '2026-12-29-orchestration-run-actor-index',
  description:
    'Adds orchestration_runs.actor_id with its foreign key and index, without blocking writes.',
  isApplied: async (context) => {
    if (!(await indexable(context))) return true;
    const key = await foreignKey(context);
    if (!key?.validated) return false;
    return (await validIndexes({ context, names: [INDEX] })).has(INDEX);
  },
  up: async (context) => {
    if (!(await indexable(context))) return;
    await runGivingWay({
      context,
      sql: 'ALTER TABLE orchestration_runs ADD COLUMN IF NOT EXISTS actor_id INTEGER',
    });
    if (!(await foreignKey(context))) {
      await runGivingWay({
        context,
        sql: `ALTER TABLE orchestration_runs ADD CONSTRAINT ${FOREIGN_KEY}
                FOREIGN KEY (actor_id) REFERENCES actors (id)
                ON UPDATE CASCADE ON DELETE SET NULL NOT VALID`,
      });
    }
    // Validating scans the rows without holding their writers.
    await runGivingWay({
      context,
      sql: `ALTER TABLE orchestration_runs VALIDATE CONSTRAINT ${FOREIGN_KEY}`,
    });
    await buildIndexConcurrently({
      context,
      name: INDEX,
      definition: 'INDEX ON orchestration_runs (actor_id)',
    });
  },
});
