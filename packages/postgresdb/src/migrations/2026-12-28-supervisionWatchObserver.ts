import { defineMigration } from '@ttoss/postgresdb';

import { runGivingWay } from './lockWait';

/**
 * A watch is of one observer, so that the search finds it by who observed.
 * The previous release names nobody, and its watches wake for anybody.
 */
export const supervisionWatchObserver = defineMigration({
  name: '2026-12-28-supervision-watch-observer',
  description:
    'Adds observer_identity to supervision_watches and to its key; the index of its search is built again with it by sync.',
  isApplied: async (context) => {
    if (!(await context.tableExists({ table: 'supervision_watches' }))) {
      return true;
    }
    const columns = await context.select({
      sql: `SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema()
               AND table_name = 'supervision_watches'
               AND column_name = 'observer_identity'`,
    });
    return columns.length > 0;
  },
  up: async (context) => {
    context.say('adding observer_identity to the key of supervision_watches');
    await runGivingWay({
      context,
      sql: `ALTER TABLE supervision_watches
              ADD COLUMN observer_identity TEXT NOT NULL DEFAULT '',
              DROP CONSTRAINT supervision_watches_pkey,
              ADD PRIMARY KEY (supervision_id, subject, name, observer_identity);
            DROP INDEX IF EXISTS supervision_watches_project_id_subject_name_idx`,
    });
  },
});
