import { defineMigration } from '@ttoss/postgresdb';

import { runGivingWay } from './lockWait';

/**
 * contract-of: 2026-12-28-supervision-watch-observer-contracted
 *
 * A supervision's watches say who saw it.
 */
export const supervisionSeenCountContracted = defineMigration({
  name: '2026-12-28-supervision-seen-count-contracted',
  description: 'Drops supervisions.seen_count.',
  isApplied: async (context) => {
    return !(await context.columnExists({
      table: 'supervisions',
      column: 'seen_count',
    }));
  },
  up: async (context) => {
    context.say('dropping supervisions.seen_count');
    await runGivingWay({
      context,
      sql: 'ALTER TABLE supervisions DROP COLUMN IF EXISTS seen_count',
    });
  },
});
