import { defineMigration } from '@ttoss/postgresdb';

const COLUMNS = [
  {
    table: 'sessions',
    column: 'generating_idempotency_key',
    type: 'varchar(255)',
  },
  {
    table: 'conversation_messages',
    column: 'generation_public_id',
    type: 'varchar(32)',
  },
  {
    table: 'generations',
    column: 'session_idempotency_key',
    type: 'varchar(255)',
  },
];

/**
 * A session turn claims its caller's key in `generations`, is announced by it
 * on its session until then, and names itself on the reply it stores. Every
 * column is nullable and new, so the previous release writes the rows it
 * always did. The unique index over `(session_id, session_idempotency_key)` is
 * the model's, built by the schema sync.
 */
export const sessionTurnIdempotencyKey = defineMigration({
  name: '2026-12-27-session-turn-idempotency-key',
  description:
    'generations.session_idempotency_key, unique per session, sessions.generating_idempotency_key and conversation_messages.generation_public_id, so a repeated session generate answers with the turn its key names.',
  isApplied: async (context) => {
    for (const { table, column } of COLUMNS) {
      if (!(await context.tableExists({ table }))) continue;
      if (!(await context.columnExists({ table, column }))) return false;
    }
    return true;
  },
  up: async (context) => {
    for (const { table, column, type } of COLUMNS) {
      if (!(await context.tableExists({ table }))) continue;
      context.say(`adding ${table}.${column}`);
      await context.addColumnIfMissing({ table, column, type });
    }
  },
});
