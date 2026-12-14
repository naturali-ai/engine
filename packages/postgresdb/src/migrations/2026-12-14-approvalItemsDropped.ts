import { defineMigration } from '@ttoss/postgresdb';

const TABLE = 'approval_items';

/**
 * contract-of: 2026-12-13-approvals-are-decisions-contracted
 *
 * Pending approvals live in `decisions`; nothing reads or writes
 * `approval_items`. Dropping the table takes its indexes and sequence; its
 * enum types go in the same statement.
 */
export const approvalItemsDropped = defineMigration({
  name: '2026-12-14-approval-items-dropped',
  description: 'Drops the approval_items table and its enum types.',
  isApplied: async (context) => {
    return !(await context.tableExists({ table: TABLE }));
  },
  up: async (context) => {
    context.say(`dropping ${TABLE} and its enum types`);
    await context.run({
      sql: `DROP TABLE IF EXISTS ${TABLE};
DROP TYPE IF EXISTS enum_approval_items_origin, enum_approval_items_status;`,
    });
  },
});
