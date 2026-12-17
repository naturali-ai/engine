import { defineMigration } from '@ttoss/postgresdb';

/**
 * The previous release reads and writes `metadata`, this one only
 * `metadata_jsonb`; while both serve, a write to either reaches the other.
 * `json` has no equality operator, so a change to it is compared as `jsonb`.
 */
const KEEP_EQUAL = `CREATE OR REPLACE FUNCTION formations_metadata_keep_equal() RETURNS trigger AS $$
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
DROP TRIGGER IF EXISTS formations_metadata_keep_equal ON formations;
CREATE TRIGGER formations_metadata_keep_equal
  BEFORE INSERT OR UPDATE ON formations
  FOR EACH ROW EXECUTE FUNCTION formations_metadata_keep_equal();`;

/**
 * Expand: a formation's `metadata` bag is stored `jsonb` in `metadata_jsonb`,
 * the filtered-bag role (README _JSON or JSONB_), backfilled from the `json`
 * column `metadata`, which a trigger keeps equal to it. The contract drops
 * `metadata` and the trigger, and backfills again.
 */
export const formationMetadataJsonb = defineMigration({
  name: '2026-12-17-formation-metadata-jsonb',
  description:
    'formations.metadata_jsonb (jsonb), backfilled from formations.metadata (json) and kept equal to it by a trigger.',
  isApplied: async (context) => {
    if (!(await context.tableExists({ table: 'formations' }))) return true;
    return context.columnExists({
      table: 'formations',
      column: 'metadata_jsonb',
    });
  },
  up: async (context) => {
    context.say(
      'backfilling formations.metadata_jsonb from formations.metadata'
    );
    // One string: the column, its backfill and the trigger land together.
    await context.run({
      sql: [
        'ALTER TABLE formations ADD COLUMN IF NOT EXISTS metadata_jsonb jsonb;',
        `UPDATE formations SET metadata_jsonb = metadata::jsonb
          WHERE metadata IS NOT NULL;`,
        KEEP_EQUAL,
      ].join('\n'),
    });
  },
});
