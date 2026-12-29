import { defineMigration, type MigrationContext } from '@ttoss/postgresdb';

import { buildIndexConcurrently, validIndexes } from './indexBuild';
import { runGivingWay } from './lockWait';

/** The model's index and key; `sync` finds them by name and adds neither. */
const INDEX = 'actors_owner_id_idx';
const FOREIGN_KEY = 'actors_owner_id_fkey';

const indexable = (context: MigrationContext) => {
  return context.tableExists({ table: 'actors' });
};

const foreignKey = async (context: MigrationContext) => {
  const [row] = await context.select<{ validated: boolean }>({
    sql: `SELECT convalidated AS validated FROM pg_constraint
           WHERE conname = $1 AND conrelid = 'actors'::regclass`,
    values: [FOREIGN_KEY],
  });
  return row;
};

/**
 * The column, its key and its index, added here rather than by `sync`, whose
 * `CREATE INDEX` and `ADD FOREIGN KEY` hold the writers of `actors` for a pass
 * over its rows. `sync` adds no key to a column that exists, so this adds it.
 */
export const actorOwner = defineMigration({
  name: '2026-12-29-actor-owner',
  description:
    'Adds actors.owner_id with its foreign key and index, without blocking writes.',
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
      sql: 'ALTER TABLE actors ADD COLUMN IF NOT EXISTS owner_id INTEGER',
    });
    if (!(await foreignKey(context))) {
      await runGivingWay({
        context,
        sql: `ALTER TABLE actors ADD CONSTRAINT ${FOREIGN_KEY}
                FOREIGN KEY (owner_id) REFERENCES actors (id)
                ON UPDATE CASCADE ON DELETE NO ACTION NOT VALID`,
      });
    }
    // Validating scans the rows without holding their writers.
    await runGivingWay({
      context,
      sql: `ALTER TABLE actors VALIDATE CONSTRAINT ${FOREIGN_KEY}`,
    });
    await buildIndexConcurrently({
      context,
      name: INDEX,
      definition: 'INDEX ON actors (owner_id)',
    });
  },
});
