import { defineMigration } from '@ttoss/postgresdb';

const RELATIONS = `
SELECT 1 FROM information_schema.tables
 WHERE table_schema = current_schema()
   AND table_name IN ('orchestration_run_tasks', 'eval_run_tasks')
UNION ALL
SELECT 1 FROM pg_type
 WHERE typname = 'enum_orchestration_run_tasks_kind'
   AND typnamespace = current_schema()::regnamespace`;

/**
 * contract-of: 2026-12-22-queue-items
 *
 * Drops the views the release before the queue table read it through, and the
 * items of an eval run that release deleted: nothing else ever ends them.
 */
export const queueItemsContracted = defineMigration({
  name: '2026-12-23-queue-items-contracted',
  description:
    'Drops the orchestration_run_tasks and eval_run_tasks views, their insert functions and the enum_orchestration_run_tasks_kind type.',
  isApplied: async (context) => {
    return (await context.select({ sql: RELATIONS })).length === 0;
  },
  up: async (context) => {
    context.say('dropping the views of queue_items');
    // One string: the drops and the delete land together.
    await context.run({
      sql: [
        'DROP VIEW IF EXISTS orchestration_run_tasks;',
        'DROP VIEW IF EXISTS eval_run_tasks;',
        'DROP FUNCTION IF EXISTS orchestration_run_tasks_insert();',
        'DROP FUNCTION IF EXISTS eval_run_tasks_insert();',
        'DROP TYPE IF EXISTS enum_orchestration_run_tasks_kind;',
        `DELETE FROM queue_items q
          WHERE q.queue = 'eval_items'
            AND NOT EXISTS (
              SELECT 1 FROM eval_runs r WHERE r.id::text = q.group_key);`,
      ].join('\n'),
    });
  },
});
