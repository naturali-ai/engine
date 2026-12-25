import { defineMigration, type MigrationContext } from '@ttoss/postgresdb';

import {
  CLEAR_CREDENTIAL_COLUMNS,
  sealedCredentialColumns,
} from './2026-12-24-sealedCredentialColumns';

const FUNCTION = 'sealed_credential_clears';

// A trigger depends on the function, so the function outlives every trigger.
const FUNCTION_LEFT = `
SELECT 1 FROM pg_proc
 WHERE proname = '${FUNCTION}' AND pronamespace = current_schema()::regnamespace`;

const existingPairs = async (context: MigrationContext) => {
  const pairs = [];
  for (const pair of CLEAR_CREDENTIAL_COLUMNS) {
    if (await context.columnExists(pair)) pairs.push(pair);
  }
  return pairs;
};

const dropSql = (args: { table: string; column: string }): string => {
  return [args.column, `${args.column}_sealed`]
    .map((on) => {
      return `DROP TRIGGER IF EXISTS ${args.table}_${args.column}_${on}_clears ON ${args.table};`;
    })
    .concat(`ALTER TABLE ${args.table} DROP COLUMN IF EXISTS ${args.column};`)
    .join('\n');
};

/**
 * contract-of: 2026-12-24-sealed-credential-columns
 *
 * Drops the clear credential columns, their triggers and the function. Only
 * the expand's release seals a clear value (the key is not the migrate
 * step's), so a clear column still holding one refuses and drops nothing.
 */
export const sealedCredentialColumnsContracted = defineMigration({
  name: '2026-12-25-sealed-credential-columns-contracted',
  description:
    'Drops each clear tool_context, pending_state and authority column beside its <column>_sealed column, their *_clears triggers and the function sealed_credential_clears.',
  isApplied: async (context) => {
    // Every probe runs before any `up`: a pending expand adds what this drops.
    if (!(await sealedCredentialColumns.isApplied?.(context))) return false;
    if ((await existingPairs(context)).length > 0) return false;
    return (await context.select({ sql: FUNCTION_LEFT })).length === 0;
  },
  up: async (context) => {
    const pairs = await existingPairs(context);
    const held: string[] = [];
    for (const pair of pairs) {
      const count = await context.countOf({
        sql: `SELECT count(*) FROM ${pair.table} WHERE ${pair.column} IS NOT NULL`,
      });
      if (count > 0) held.push(`${pair.table}.${pair.column} (${count})`);
    }
    if (held.length > 0) {
      throw new Error(
        `Clear credential values are not sealed yet: ${held.join(', ')}. The release serving seals them every hour; deploy again once it has.`
      );
    }
    context.say(`dropping ${pairs.length} clear credential columns`);
    // One string: a column never goes without its triggers.
    await context.run({
      sql: [
        ...pairs.map(dropSql),
        `DROP FUNCTION IF EXISTS ${FUNCTION}();`,
      ].join('\n'),
    });
  },
});
