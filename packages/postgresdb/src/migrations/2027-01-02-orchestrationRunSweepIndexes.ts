import { defineMigration, type MigrationContext } from '@ttoss/postgresdb';

import { buildIndexConcurrently, validIndexes } from './indexBuild';

/** The model's indexes; `sync` finds them by name and builds no second one. */
const INDEXES = [
  {
    name: 'orchestration_runs_wake_at_idx',
    definition: `INDEX ON orchestration_runs (wake_at) WHERE status = 'sleeping'`,
  },
  {
    name: 'orchestration_runs_lease_expires_at_idx',
    definition: `INDEX ON orchestration_runs (lease_expires_at) WHERE status = 'running'`,
  },
] as const;

const NAMES = INDEXES.map((index) => {
  return index.name;
});

const indexable = (context: MigrationContext) => {
  return context.tableExists({ table: 'orchestration_runs' });
};

/**
 * Built here rather than by `sync`, whose `CREATE INDEX` holds the writers of
 * `orchestration_runs` for the whole build.
 */
export const orchestrationRunSweepIndexes = defineMigration({
  name: '2027-01-02-orchestration-run-sweep-indexes',
  description:
    'Builds the partial indexes of sleeping runs by wake and running runs by lease, without blocking writes.',
  isApplied: async (context) => {
    if (!(await indexable(context))) return true;
    const valid = await validIndexes({ context, names: NAMES });
    return NAMES.every((name) => {
      return valid.has(name);
    });
  },
  up: async (context) => {
    if (!(await indexable(context))) return;
    for (const index of INDEXES) {
      await buildIndexConcurrently({ context, ...index });
    }
  },
});
