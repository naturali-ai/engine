import { defineMigration, type MigrationContext } from '@ttoss/postgresdb';

import {
  CONFIRM,
  rewritePlaybookConfirmGrants,
} from './playbookConfirmGrantRewrite';
import { AUTHORITY_TABLES } from './srnRewriteRows';

/**
 * A playbook node waiting on a person's confirmation is a `decision` node,
 * answered through its decision. Every stored statement granting
 * `playbooks:ConfirmPlaybookCaseNode` grants `deciders:AnswerDecision` on
 * `playbook_case` decisions instead. Stored `confirm` nodes are read as
 * `decision` nodes until the contract rewrites them, since the previous
 * release refuses a `decision` node it reads.
 */
const GRANT_COLUMNS = [
  { table: 'policies', column: 'document' },
  { table: 'formations', column: 'template' },
  { table: 'formation_resources', column: 'last_applied_properties' },
  ...AUTHORITY_TABLES.map((table) => {
    return { table, column: 'authority' };
  }),
];

type Pending = { table: string; id: unknown; value: unknown };

const pendingGrants = async (context: MigrationContext): Promise<Pending[]> => {
  const pending: Pending[] = [];
  const marker = CONFIRM.split(':')[0];
  for (const { table, column } of GRANT_COLUMNS) {
    if (
      !(await context.tableExists({ table })) ||
      !(await context.columnExists({ table, column }))
    ) {
      continue;
    }
    const rows = await context.select<{ id: unknown; text: string }>({
      sql: `SELECT id, ${column}::text AS text FROM ${table}
            WHERE strpos(${column}::text, '"${marker}') > 0
               OR strpos(${column}::text, '"*"') > 0 ORDER BY id`,
    });
    for (const row of rows) {
      const before: unknown = JSON.parse(row.text);
      const value = rewritePlaybookConfirmGrants(before);
      if (JSON.stringify(value) !== JSON.stringify(before)) {
        pending.push({ table, id: row.id, value });
      }
    }
  }
  return pending;
};

const rewriteGrants = async (context: MigrationContext): Promise<void> => {
  const pending = await pendingGrants(context);
  context.say(
    `rewriting playbook confirmation grants in ${pending.length} rows`
  );
  if (pending.length === 0) return;
  const touched = GRANT_COLUMNS.filter(({ table }) => {
    return pending.some((row) => {
      return row.table === table;
    });
  });
  const updates = touched.map(({ table, column }, index) => {
    return `u${index} AS (UPDATE ${table} t SET ${column} = i.value::json
      FROM input i WHERE i.tbl = '${table}' AND t.id::text = i.id RETURNING 1)`;
  });
  // One statement, so no row keeps an action no route checks any more.
  await context.run({
    sql: `WITH input AS (
        SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(tbl text, id text, value text)
      ), ${updates.join(', ')} SELECT 1`,
    values: [
      JSON.stringify(
        pending.map(({ table, id, value }) => {
          return { tbl: table, id: String(id), value: JSON.stringify(value) };
        })
      ),
    ],
  });
};

export const playbookDecisionNodes = defineMigration({
  name: '2026-12-12-playbook-decision-nodes',
  description:
    'Grants of playbooks:ConfirmPlaybookCaseNode become grants of deciders:AnswerDecision on playbook_case decisions.',
  isApplied: async (context) => {
    return (await pendingGrants(context)).length === 0;
  },
  up: async (context) => {
    await rewriteGrants(context);
  },
});
