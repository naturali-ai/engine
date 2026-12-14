import { defineMigration, type MigrationContext } from '@ttoss/postgresdb';

import {
  withDecisionExpiry,
  withGuardrailClasses,
  withGuardrailConfigClasses,
} from './guardrailVocabularyRewrite';

/**
 * Guardrail classes are `execute | guard | require_decision | block`, a
 * failing guard always trips, and an evaluation's outcome is `execute |
 * require_decision | block | trip`:
 *
 * - every stored guardrail document and archived version is rewritten from the
 *   letter form, `escalate` into a class expression
 *   (`guardrailVocabularyRewrite.ts`);
 * - every recorded evaluation's class and outcome take the new names;
 * - every archived agent version's `on_approval_expiry` is `on_decision_expiry`.
 */
const JSON_COLUMNS = [
  { table: 'guardrails', column: 'document', rewrite: withGuardrailClasses },
  {
    table: 'guardrail_versions',
    column: 'config',
    rewrite: withGuardrailConfigClasses,
  },
  { table: 'agent_versions', column: 'config', rewrite: withDecisionExpiry },
];

const CLASS_CASE = `CASE resolved_class WHEN 'A' THEN 'execute' WHEN 'B' THEN 'guard'
  WHEN 'C' THEN 'require_decision' WHEN 'D' THEN 'block' ELSE resolved_class END`;

const OUTCOME_CASE = `CASE decision WHEN 'route_to_approval' THEN 'require_decision'
  WHEN 'blocked' THEN 'block' WHEN 'tripwire' THEN 'trip' ELSE decision END`;

const OLD_EVALUATIONS = `resolved_class IN ('A', 'B', 'C', 'D')
  OR decision IN ('route_to_approval', 'blocked', 'tripwire')`;

type Pending = { table: string; id: unknown; value: unknown };

const asObject = (value: unknown): object | null => {
  return typeof value === 'object' && value !== null ? value : null;
};

const pendingRows = async (context: MigrationContext): Promise<Pending[]> => {
  const pending: Pending[] = [];
  for (const { table, column, rewrite } of JSON_COLUMNS) {
    if (!(await context.tableExists({ table }))) continue;
    const rows = await context.select<{ id: unknown; text: string }>({
      sql: `SELECT id, ${column}::text AS text FROM ${table} ORDER BY id`,
    });
    for (const row of rows) {
      const before = asObject(JSON.parse(row.text));
      if (!before) continue;
      const value = rewrite(before);
      if (value !== before) pending.push({ table, id: row.id, value });
    }
  }
  return pending;
};

const oldEvaluationCount = async (
  context: MigrationContext
): Promise<number> => {
  if (!(await context.tableExists({ table: 'guardrail_evaluations' }))) {
    return 0;
  }
  const [row] = await context.select<{ count: string }>({
    sql: `SELECT count(*) AS count FROM guardrail_evaluations WHERE ${OLD_EVALUATIONS}`,
  });
  return Number(row?.count ?? 0);
};

export const pendingGuardrailOutcomes = async (
  context: MigrationContext
): Promise<number> => {
  return (
    (await pendingRows(context)).length + (await oldEvaluationCount(context))
  );
};

export const rewriteGuardrailOutcomes = async (
  context: MigrationContext
): Promise<void> => {
  const pending = await pendingRows(context);
  const evaluations = await oldEvaluationCount(context);
  context.say(
    `rewriting ${pending.length} guardrail and agent version rows and ${evaluations} evaluations`
  );
  const updates = JSON_COLUMNS.filter(({ table }) => {
    return pending.some((row) => {
      return row.table === table;
    });
  }).map(({ table, column }, index) => {
    return `u${index} AS (UPDATE ${table} t SET ${column} = i.value::json
      FROM input i WHERE i.tbl = '${table}' AND t.id::text = i.id RETURNING 1)`;
  });
  if (evaluations > 0) {
    updates.push(`e AS (UPDATE guardrail_evaluations
      SET resolved_class = ${CLASS_CASE}, decision = ${OUTCOME_CASE}
      WHERE ${OLD_EVALUATIONS} RETURNING 1)`);
  }
  if (updates.length === 0) return;
  // One statement, so no guardrail is left half in the letter form.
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

export const guardrailOutcomes = defineMigration({
  name: '2026-12-13-guardrail-outcomes',
  description:
    'Guardrail documents, versions and evaluations take the execute / guard / require_decision / block classes and the trip outcome; agent versions take on_decision_expiry.',
  isApplied: async (context) => {
    return (await pendingGuardrailOutcomes(context)) === 0;
  },
  up: async (context) => {
    await rewriteGuardrailOutcomes(context);
  },
});
