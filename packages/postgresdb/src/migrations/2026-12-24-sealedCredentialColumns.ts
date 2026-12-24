import { defineMigration, type MigrationContext } from '@ttoss/postgresdb';

import { triggerToolContext } from './2026-09-20-triggerToolContext';
import { workAuthority } from './2026-11-13-workAuthority';

/**
 * Each column holding a caller's credential in the clear, beside the
 * `<column>_sealed` column that holds it encrypted.
 */
export const CLEAR_CREDENTIAL_COLUMNS = [
  { table: 'sessions', column: 'tool_context' },
  { table: 'tasks', column: 'tool_context' },
  { table: 'tasks', column: 'authority' },
  { table: 'triggers', column: 'tool_context' },
  { table: 'orchestration_runs', column: 'tool_context' },
  { table: 'orchestration_runs', column: 'authority' },
  { table: 'eval_runs', column: 'tool_context' },
  { table: 'eval_runs', column: 'authority' },
  { table: 'generations', column: 'pending_state' },
  { table: 'generations', column: 'authority' },
  { table: 'trigger_firings', column: 'authority' },
  { table: 'playbook_executions', column: 'authority' },
] as const;

const FUNCTION = 'sealed_credential_clears';

const triggerName = (args: { table: string; column: string; on: string }) => {
  return `${args.table}_${args.column}_${args.on}_clears`;
};

/**
 * Writing one column of a pair clears the other: a release that writes the
 * sealed column leaves no clear value behind, and one that writes the clear
 * column leaves no stale sealed value. `UPDATE OF` fires on a column the
 * statement sets, whatever its value.
 */
const pairSql = (args: { table: string; column: string }): string => {
  const sealed = `${args.column}_sealed`;
  const clear = (on: string, other: string) => {
    const name = triggerName({ ...args, on });
    return `
DROP TRIGGER IF EXISTS ${name} ON ${args.table};
CREATE TRIGGER ${name} BEFORE UPDATE OF ${on} ON ${args.table}
  FOR EACH ROW EXECUTE FUNCTION ${FUNCTION}('${other}');`;
  };
  return [
    `ALTER TABLE ${args.table} ADD COLUMN IF NOT EXISTS ${sealed} TEXT;`,
    clear(sealed, args.column),
    clear(args.column, sealed),
  ].join('\n');
};

const CREATE_FUNCTION = `
CREATE OR REPLACE FUNCTION ${FUNCTION}() RETURNS trigger AS $$
BEGIN
  RETURN jsonb_populate_record(NEW, jsonb_build_object(TG_ARGV[0], NULL));
END;
$$ LANGUAGE plpgsql;`;

/** The pairs whose clear column exists: a fresh database has none to keep. */
const existingPairs = async (context: MigrationContext) => {
  const pairs = [];
  for (const pair of CLEAR_CREDENTIAL_COLUMNS) {
    if (await context.columnExists(pair)) pairs.push(pair);
  }
  return pairs;
};

/**
 * Adds a sealed column beside each clear credential column. The server seals
 * the clear values (`lib/clearColumnSealing.ts`): the key is not the migrate
 * step's.
 */
export const sealedCredentialColumns = defineMigration({
  name: '2026-12-24-sealed-credential-columns',
  description:
    'Adds a <column>_sealed TEXT column beside each column holding a tool_context or an authority, and triggers that clear one column of a pair when the other is written.',
  isApplied: async (context) => {
    // Every probe runs before any `up`: while a writer of a clear column is
    // pending, the column it adds has no triggers yet.
    for (const writer of [triggerToolContext, workAuthority]) {
      if (!(await writer.isApplied?.(context))) return false;
    }
    for (const pair of await existingPairs(context)) {
      const rows = await context.select({
        sql: `SELECT 1 FROM pg_trigger
               WHERE tgname = '${triggerName({ ...pair, on: pair.column })}'`,
      });
      if (rows.length === 0) return false;
    }
    return true;
  },
  up: async (context) => {
    const pairs = await existingPairs(context);
    if (pairs.length === 0) return;
    context.say(`sealing ${pairs.length} credential columns`);
    // One string: a pair never has its column without its triggers.
    await context.run({
      sql: [CREATE_FUNCTION, ...pairs.map(pairSql)].join('\n'),
    });
  },
});
