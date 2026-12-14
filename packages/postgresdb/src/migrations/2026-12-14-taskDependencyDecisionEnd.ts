import { defineMigration } from '@ttoss/postgresdb';

/**
 * A dependency's end is a task or a decision, so `depends_on_task_id` is null
 * on a decision edge. The previous release writes it on every edge it adds.
 */
export const taskDependencyDecisionEnd = defineMigration({
  name: '2026-12-14-task-dependency-decision-end',
  description:
    'Makes task_dependencies.depends_on_task_id nullable; a decision edge names depends_on_decision_id instead.',
  isApplied: async (context) => {
    if (!(await context.tableExists({ table: 'task_dependencies' }))) {
      return true;
    }
    const [column] = await context.select<{ is_nullable: string }>({
      sql: `SELECT is_nullable FROM information_schema.columns
             WHERE table_schema = current_schema()
               AND table_name = 'task_dependencies'
               AND column_name = 'depends_on_task_id'`,
    });
    return column?.is_nullable !== 'NO';
  },
  up: async (context) => {
    context.say('making task_dependencies.depends_on_task_id nullable');
    await context.run({
      sql: 'ALTER TABLE task_dependencies ALTER COLUMN depends_on_task_id DROP NOT NULL',
    });
  },
});
