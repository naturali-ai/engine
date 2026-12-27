import { defineMigration } from '@ttoss/postgresdb';

/**
 * The two old task tables count: probes run before any pending migration, and
 * the one that turns those into `queue_items` numbers it in 32 bits.
 */
const NARROW = `
SELECT 1 FROM information_schema.columns
 WHERE table_schema = current_schema()
   AND table_name IN ('queue_items', 'orchestration_run_tasks', 'eval_run_tasks')
   AND column_name = 'id' AND data_type = 'integer'
UNION ALL
SELECT 1 FROM information_schema.sequences
 WHERE sequence_schema = current_schema()
   AND sequence_name = 'queue_items_id_seq' AND data_type = 'integer'`;

/**
 * Not an expand: a server whose model says `integer` reads and writes the wider
 * column, because it only hands an id back to the database.
 */
export const queueItemIdsBigint = defineMigration({
  name: '2026-12-27-queue-item-ids-bigint',
  description:
    'queue_items.id and its sequence from integer to bigint. Rewrites the table under an exclusive lock.',
  isApplied: async (context) => {
    return (await context.select({ sql: NARROW })).length === 0;
  },
  up: async (context) => {
    context.say('widening queue_items.id to bigint');
    // One string: the column and its sequence widen together.
    await context.run({
      sql: [
        'ALTER TABLE IF EXISTS queue_items ALTER COLUMN id TYPE bigint;',
        'ALTER SEQUENCE IF EXISTS queue_items_id_seq AS bigint;',
      ].join('\n'),
    });
  },
});
