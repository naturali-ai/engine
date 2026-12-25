import { defineMigration } from '@ttoss/postgresdb';

/**
 * An event trigger's firing is owned by the database from the moment it is
 * matched: `idempotency_key` so a redelivered event cannot run a target twice,
 * `causation_chain` so a firing run outside the emitting request still knows
 * the cycle it is part of. `attempts` and `lease_expires_at` come with them;
 * no model names them, and `2026-12-25-trigger-firing-lease-dropped` drops them.
 *
 * `sync` creates missing tables and never alters an existing one, so these are
 * a migration, applied once `idempotency_key` exists. Every column is nullable
 * or defaulted: a firing written before they exist had no key and no stored
 * chain, which is exactly what those values say.
 */
export const durableEventFirings = defineMigration({
  name: '2026-09-21-durable-event-firings',
  description:
    'trigger_firings gains idempotency_key, causation_chain, attempts and lease_expires_at, so an event firing survives the process that matched it.',
  isApplied: async (context) => {
    if (!(await context.tableExists({ table: 'trigger_firings' }))) return true;
    return context.columnExists({
      table: 'trigger_firings',
      column: 'idempotency_key',
    });
  },
  up: async (context) => {
    context.say('adding trigger_firings durability columns');

    // One multi-statement string: Postgres runs a simple query's statements in
    // a single implicit transaction, so the row is never observed carrying a
    // key with no lease to redeliver it under. Separate `run` calls would lose
    // that — they can land on different pooled connections.
    await context.run({
      sql: `
        ALTER TABLE trigger_firings
          ADD COLUMN IF NOT EXISTS idempotency_key varchar(255),
          ADD COLUMN IF NOT EXISTS causation_chain jsonb,
          ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0,
          ADD COLUMN IF NOT EXISTS lease_expires_at timestamp with time zone;
      `,
    });
  },
});
