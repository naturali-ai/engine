import { defineMigration } from '@ttoss/postgresdb';

const COLUMNS = [
  { column: 'idempotency_key', type: 'varchar(255)' },
  { column: 'idempotency_caller', type: 'varchar(64)' },
  { column: 'idempotency_digest', type: 'varchar(64)' },
];

/**
 * A session's create claims its caller's key on the row it writes. The columns
 * are new and nullable, so the previous release writes the rows it always did.
 * The unique index over `(project_id, idempotency_caller, idempotency_key)` is
 * the model's, built by the schema sync.
 */
export const sessionCreateIdempotencyKey = defineMigration({
  name: '2026-12-27-session-create-idempotency-key',
  description:
    'sessions.idempotency_key, unique per project and caller, with the digests of the caller and of the request it names, so a repeated create opens no second session.',
  isApplied: async (context) => {
    if (!(await context.tableExists({ table: 'sessions' }))) return true;
    for (const { column } of COLUMNS) {
      if (!(await context.columnExists({ table: 'sessions', column }))) {
        return false;
      }
    }
    return true;
  },
  up: async (context) => {
    context.say('adding sessions.idempotency_key, _caller and _digest');
    for (const { column, type } of COLUMNS) {
      await context.addColumnIfMissing({ table: 'sessions', column, type });
    }
  },
});
