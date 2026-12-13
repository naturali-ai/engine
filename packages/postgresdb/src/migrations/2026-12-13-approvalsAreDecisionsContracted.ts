import { defineMigration } from '@ttoss/postgresdb';

import { copyPending, rewriteGrants } from './2026-12-12-approvalsAreDecisions';

const ACTIVITY_KINDS = `UPDATE activity_entries SET kind = 'decision_created'
  WHERE kind::text = 'approval_created';
UPDATE activity_entries SET kind = 'decision_answered'
  WHERE kind::text = 'approval_resolved';`;

const DROP = `DROP TABLE IF EXISTS approval_items;
DROP TYPE IF EXISTS enum_approval_items_origin;
DROP TYPE IF EXISTS enum_approval_items_status;`;

/**
 * contract-of: 2026-12-12-approvals-are-decisions
 *
 * Carries again what the previous release left in `approval_items` and in
 * `approvals:` grants and activity kinds, then drops `approval_items`.
 */
export const approvalsAreDecisionsContracted = defineMigration({
  name: '2026-12-13-approvals-are-decisions-contracted',
  description:
    'Carries pending approval_items into decisions and approvals grants into deciders grants again, renames the approval activity kinds to the decision ones, and drops approval_items with its enum types.',
  isApplied: async (context) => {
    return !(await context.tableExists({ table: 'approval_items' }));
  },
  up: async (context) => {
    await copyPending(context);
    await rewriteGrants(context);
    const activity = await context.tableExists({ table: 'activity_entries' });
    context.say('renaming approval activity kinds and dropping approval_items');
    // One statement: once the table is gone `isApplied` holds, so the kinds
    // rename with the drop or not at all.
    await context.run({
      sql: [activity ? ACTIVITY_KINDS : '', DROP].join('\n'),
    });
  },
});
