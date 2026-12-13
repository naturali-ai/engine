import { defineMigration } from '@ttoss/postgresdb';

import { copyPending, rewriteGrants } from './2026-12-12-approvalsAreDecisions';

const ACTIVITY_KINDS = `UPDATE activity_entries SET kind = 'decision_created'
  WHERE kind::text = 'approval_created';
UPDATE activity_entries SET kind = 'decision_answered'
  WHERE kind::text = 'approval_resolved';`;

const EMPTY = 'DELETE FROM approval_items;';

/**
 * contract-of: 2026-12-12-approvals-are-decisions
 *
 * Carries again what the previous release left in `approval_items` and in
 * `approvals:` grants and activity kinds, then empties `approval_items`. The
 * table stays while the release that counts it on project delete still serves.
 */
export const approvalsAreDecisionsContracted = defineMigration({
  name: '2026-12-13-approvals-are-decisions-contracted',
  description:
    'Carries pending approval_items into decisions and approvals grants into deciders grants again, renames the approval activity kinds to the decision ones, and empties approval_items.',
  isApplied: async (context) => {
    if (!(await context.tableExists({ table: 'approval_items' }))) return true;
    const [item] = await context.select<{ id: number }>({
      sql: 'SELECT id FROM approval_items LIMIT 1',
    });
    if (item) return false;
    if (!(await context.tableExists({ table: 'activity_entries' })))
      return true;
    const [entry] = await context.select<{ id: number }>({
      sql: `SELECT id FROM activity_entries
              WHERE kind::text IN ('approval_created', 'approval_resolved')
              LIMIT 1`,
    });
    return !entry;
  },
  up: async (context) => {
    await copyPending(context);
    await rewriteGrants(context);
    const activity = await context.tableExists({ table: 'activity_entries' });
    context.say('renaming approval activity kinds and emptying approval_items');
    // One statement: `isApplied` reads the emptied table and the kinds, so
    // they change together or not at all.
    await context.run({
      sql: [activity ? ACTIVITY_KINDS : '', EMPTY].join('\n'),
    });
  },
});
