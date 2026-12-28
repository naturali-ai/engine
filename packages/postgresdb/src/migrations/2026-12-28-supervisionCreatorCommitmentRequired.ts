import { defineMigration } from '@ttoss/postgresdb';

import { runGivingWay } from './lockWait';

/**
 * The canonical JSON of a creator, written by `JSON.stringify`: its strings are
 * so already, and it has no array and only plain keys.
 */
const CANONICAL = `
  CREATE FUNCTION pg_temp.canonical(value json) RETURNS text
  LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE json_typeof(value)
      WHEN 'object' THEN (
        SELECT '{' || COALESCE(string_agg(
                 to_json(key)::text || ':' || pg_temp.canonical(item.value),
                 ',' ORDER BY key COLLATE "C"), '') || '}'
          FROM json_each(value) AS item(key, value))
      ELSE value::text
    END
  $$`;

/**
 * What the genesis of a supervision commits to of its creator, as a writer has
 * the text: an erasure compares it. Empty where nothing says who that was.
 */
const COMMITMENT = `
  SELECT id, (
           '{"kind":' || COALESCE((creator->'kind')::text, 'null')
             || ',"commitment":"' || COALESCE('sha256s:' || encode(sha256(
                  CASE WHEN creator_salt ~ '^[0-9a-f]{32}$'
                    THEN decode(creator_salt, 'hex') END
                  || convert_to(pg_temp.canonical(who.value), 'UTF8')
                ), 'hex'), '') || '"}'
         )::json AS commitment
    FROM supervisions LEFT JOIN LATERAL (
      SELECT json_object_agg(key, value) AS value
        FROM json_each(creator) WHERE key <> 'kind'
    ) who ON true
   WHERE creator_commitment IS NULL`;

/**
 * contract-of: 2026-12-28-supervision-content-erasable
 *
 * The rows refuse any change but their own, so their triggers are off while
 * nobody else reaches the table.
 */
export const supervisionCreatorCommitmentRequired = defineMigration({
  name: '2026-12-28-supervision-creator-commitment-required',
  description: 'Fills supervisions.creator_commitment and requires it.',
  isApplied: async (context) => {
    if (!(await context.tableExists({ table: 'supervisions' }))) return true;
    const required = await context.select({
      sql: `SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema()
               AND table_name = 'supervisions'
               AND column_name = 'creator_commitment' AND is_nullable = 'NO'`,
    });
    return required.length > 0;
  },
  up: async (context) => {
    context.say('requiring supervisions.creator_commitment');
    await runGivingWay({
      context,
      sql: `LOCK TABLE supervisions IN ACCESS EXCLUSIVE MODE;
            ${CANONICAL};
            ALTER TABLE supervisions
              ADD COLUMN IF NOT EXISTS creator json,
              ADD COLUMN IF NOT EXISTS creator_salt varchar(32),
              ADD COLUMN IF NOT EXISTS creator_commitment json,
              DISABLE TRIGGER USER;
            UPDATE supervisions it SET creator_commitment = made.commitment
              FROM (${COMMITMENT}) made WHERE made.id = it.id;
            ALTER TABLE supervisions
              ALTER COLUMN creator_commitment SET NOT NULL,
              ENABLE TRIGGER USER;
            DROP FUNCTION pg_temp.canonical(json)`,
    });
  },
});
