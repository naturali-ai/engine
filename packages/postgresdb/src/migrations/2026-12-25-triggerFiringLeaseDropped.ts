import { defineMigration } from '@ttoss/postgresdb';

const INDEX = 'trigger_firings_status_lease_expires_at_idx';

const LEFT = `
SELECT column_name AS name FROM information_schema.columns
 WHERE table_schema = current_schema()
   AND table_name = 'trigger_firings'
   AND column_name IN ('lease_expires_at', 'attempts')
UNION ALL
SELECT indexname FROM pg_indexes
 WHERE schemaname = current_schema() AND indexname = '${INDEX}'`;

/**
 * A firing's own lease and attempt count: its queue item holds the lease and
 * counts the attempts, and every release that can serve beside this one names
 * neither column.
 */
export const triggerFiringLeaseDropped = defineMigration({
  name: '2026-12-25-trigger-firing-lease-dropped',
  description: `Drops the index ${INDEX} and the columns trigger_firings.lease_expires_at and trigger_firings.attempts.`,
  isApplied: async (context) => {
    return (await context.select({ sql: LEFT })).length === 0;
  },
  up: async (context) => {
    context.say(`dropping ${INDEX}, lease_expires_at and attempts`);
    await context.run({
      sql: [
        `DROP INDEX IF EXISTS "${INDEX}";`,
        'ALTER TABLE IF EXISTS trigger_firings DROP COLUMN IF EXISTS lease_expires_at, DROP COLUMN IF EXISTS attempts;',
      ].join('\n'),
    });
  },
});
