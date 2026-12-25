import { defineMigration } from '@ttoss/postgresdb';

const TABLES = ['playbook_executions', 'playbook_exports'] as const;

const LEASE_COLUMNS = `
SELECT table_name FROM information_schema.columns
 WHERE table_schema = current_schema()
   AND table_name IN (${TABLES.map((table) => {
     return `'${table}'`;
   }).join(', ')})
   AND column_name = 'lease_expires_at'`;

/**
 * The playbook executions' and exports' own lease: the queue item holds it,
 * and every release that can serve beside this one names neither column.
 */
export const playbookLeaseDropped = defineMigration({
  name: '2026-12-24-playbook-lease-dropped',
  description:
    'Drops playbook_executions.lease_expires_at and playbook_exports.lease_expires_at.',
  isApplied: async (context) => {
    return (await context.select({ sql: LEASE_COLUMNS })).length === 0;
  },
  up: async (context) => {
    context.say(
      'dropping lease_expires_at from playbook executions and exports'
    );
    await context.run({
      sql: TABLES.map((table) => {
        return `ALTER TABLE IF EXISTS ${table} DROP COLUMN IF EXISTS lease_expires_at;`;
      }).join('\n'),
    });
  },
});
