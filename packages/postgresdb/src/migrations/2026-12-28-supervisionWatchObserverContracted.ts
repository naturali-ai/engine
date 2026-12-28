import { defineMigration } from '@ttoss/postgresdb';

import { DELETING_PROJECT_SETTING } from '../rowInvariants';
import { runGivingWay } from './lockWait';

/**
 * contract-of: 2026-12-28-supervision-watch-observer
 *
 * The watches that name nobody go, by the exemption the row invariants give to
 * a project being deleted. `supervisions.seen_count` stays one release: the
 * previous one still reads it.
 */
export const supervisionWatchObserverContracted = defineMigration({
  name: '2026-12-28-supervision-watch-observer-contracted',
  description:
    "Deletes the supervision_watches whose observer_identity is '' and drops the column's default.",
  isApplied: async (context) => {
    if (!(await context.tableExists({ table: 'supervision_watches' }))) {
      return true;
    }
    const left = await context.select({
      sql: `SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema()
               AND table_name = 'supervision_watches'
               AND column_name = 'observer_identity'
               AND column_default IS NOT NULL
            UNION ALL
            SELECT 1 WHERE EXISTS (
              SELECT FROM supervision_watches WHERE observer_identity = '')`,
    });
    return left.length === 0;
  },
  up: async (context) => {
    context.say('deleting the supervision_watches of nobody');
    await runGivingWay({
      context,
      sql: `ALTER TABLE supervision_watches
              ALTER COLUMN observer_identity DROP DEFAULT;
            DO $$
            DECLARE
              project integer;
            BEGIN
              FOR project IN SELECT DISTINCT project_id
                FROM supervision_watches WHERE observer_identity = ''
              LOOP
                PERFORM set_config(
                  '${DELETING_PROJECT_SETTING}', project::text, true);
                DELETE FROM supervision_watches
                 WHERE project_id = project AND observer_identity = '';
              END LOOP;
              PERFORM set_config('${DELETING_PROJECT_SETTING}', '', true);
            END $$`,
    });
  },
});
