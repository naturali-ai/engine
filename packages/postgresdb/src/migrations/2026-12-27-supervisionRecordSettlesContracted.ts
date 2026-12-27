import { defineMigration } from '@ttoss/postgresdb';

const TABLE = 'supervision_records';
const COLUMNS = ['settles', 'action_until'];

/**
 * contract-of: 2026-12-27-supervision-record-settles-nullable
 *
 * A record says both in its `decision`, as `effect` and `action_until`.
 */
export const supervisionRecordSettlesContracted = defineMigration({
  name: '2026-12-27-supervision-record-settles-contracted',
  description: 'Drops supervision_records.settles and .action_until.',
  isApplied: async (context) => {
    for (const column of COLUMNS) {
      if (await context.columnExists({ table: TABLE, column })) return false;
    }
    return true;
  },
  up: async (context) => {
    context.say('dropping supervision_records.settles and .action_until');
    const drops = COLUMNS.map((column) => {
      return `DROP COLUMN IF EXISTS ${column}`;
    });
    await context.run({ sql: `ALTER TABLE ${TABLE} ${drops.join(', ')}` });
  },
});
