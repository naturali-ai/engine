import { defineMigration } from '@ttoss/postgresdb';

/**
 * The previous release reads and writes `metadata`, this one only
 * `metadata_jsonb`; while both serve, a write to either reaches the other.
 * `json` has no equality operator, so a change to it is compared as `jsonb`.
 */
const KEEP_EQUAL = `CREATE OR REPLACE FUNCTION decisions_metadata_keep_equal() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.metadata_jsonb IS NULL THEN
      NEW.metadata_jsonb := NEW.metadata::jsonb;
    ELSE
      NEW.metadata := NEW.metadata_jsonb::json;
    END IF;
  ELSIF NEW.metadata_jsonb IS DISTINCT FROM OLD.metadata_jsonb THEN
    NEW.metadata := NEW.metadata_jsonb::json;
  ELSIF NEW.metadata::jsonb IS DISTINCT FROM OLD.metadata::jsonb THEN
    NEW.metadata_jsonb := NEW.metadata::jsonb;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS decisions_metadata_keep_equal ON decisions;
CREATE TRIGGER decisions_metadata_keep_equal
  BEFORE INSERT OR UPDATE ON decisions
  FOR EACH ROW EXECUTE FUNCTION decisions_metadata_keep_equal();`;

/**
 * Expand: a decision's `metadata` bag is stored `jsonb` in `metadata_jsonb`,
 * the filtered-bag role (README _JSON or JSONB_), backfilled from the `json`
 * column `metadata`, which a trigger keeps equal to it. The contract drops
 * `metadata` and the trigger, and backfills again.
 */
export const decisionMetadataJsonb = defineMigration({
  name: '2026-12-14-decision-metadata-jsonb',
  description:
    'decisions.metadata_jsonb (jsonb), backfilled from decisions.metadata (json) and kept equal to it by a trigger.',
  isApplied: async (context) => {
    if (!(await context.tableExists({ table: 'decisions' }))) return true;
    return context.columnExists({
      table: 'decisions',
      column: 'metadata_jsonb',
    });
  },
  up: async (context) => {
    context.say('backfilling decisions.metadata_jsonb from decisions.metadata');
    // One string: the column, its backfill and the trigger land together.
    await context.run({
      sql: [
        'ALTER TABLE decisions ADD COLUMN IF NOT EXISTS metadata_jsonb jsonb;',
        `UPDATE decisions SET metadata_jsonb = metadata::jsonb
          WHERE metadata IS NOT NULL;`,
        KEEP_EQUAL,
      ].join('\n'),
    });
  },
});
