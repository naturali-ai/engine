import { defineMigration, type MigrationContext } from '@ttoss/postgresdb';

import {
  pendingGuardrailOutcomes,
  rewriteGuardrailOutcomes,
} from './2026-12-13-guardrailOutcomes';

/**
 * contract-of: 2026-12-13-guardrail-outcomes
 *
 * Rewrites the old guardrail vocabulary the previous release wrote while the
 * expand deployed: guardrail documents and versions, evaluations and agent
 * versions, and each `approval_expired` exception as `decision_expired`. The
 * `approval_expired` enum label stays, unused: `sync` only ever adds a label.
 */

const OLD_EXCEPTIONS = `kind::text = 'approval_expired'`;

const oldExceptionCount = async (
  context: MigrationContext
): Promise<number> => {
  if (!(await context.tableExists({ table: 'exception_items' }))) return 0;
  return context.countOf({
    sql: `SELECT count(*) FROM exception_items WHERE ${OLD_EXCEPTIONS}`,
  });
};

export const guardrailOutcomesContracted = defineMigration({
  name: '2026-12-14-guardrail-outcomes-contracted',
  description:
    'Reruns the guardrail vocabulary rewrite and files approval_expired exceptions as decision_expired.',
  isApplied: async (context) => {
    return (
      (await pendingGuardrailOutcomes(context)) === 0 &&
      (await oldExceptionCount(context)) === 0
    );
  },
  up: async (context) => {
    await rewriteGuardrailOutcomes(context);
    const exceptions = await oldExceptionCount(context);
    context.say(
      `filing ${exceptions} approval_expired exceptions as decision_expired`
    );
    if (exceptions === 0) return;
    await context.run({
      sql: `UPDATE exception_items SET kind = 'decision_expired'
             WHERE ${OLD_EXCEPTIONS}`,
    });
  },
});
