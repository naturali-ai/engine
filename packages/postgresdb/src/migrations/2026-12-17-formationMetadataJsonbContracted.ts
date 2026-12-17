import { defineMigration } from '@ttoss/postgresdb';

/**
 * contract-of: 2026-12-17-formation-metadata-jsonb
 *
 * Backfills again any bag the trigger did not mirror, then drops the trigger,
 * its function and the `json` column `metadata`.
 */
export const formationMetadataJsonbContracted = defineMigration({
  name: '2026-12-17-formation-metadata-jsonb-contracted',
  description:
    'Drops formations.metadata (json) and the formations_metadata_keep_equal trigger and function.',
  isApplied: async (context) => {
    if (!(await context.tableExists({ table: 'formations' }))) return true;
    return !(await context.columnExists({
      table: 'formations',
      column: 'metadata',
    }));
  },
  up: async (context) => {
    context.say('dropping formations.metadata and its keep-equal trigger');
    // One string: the backfill and the drops land together.
    await context.run({
      sql: [
        'DROP TRIGGER IF EXISTS formations_metadata_keep_equal ON formations;',
        'DROP FUNCTION IF EXISTS formations_metadata_keep_equal();',
        `UPDATE formations SET metadata_jsonb = metadata::jsonb
          WHERE metadata_jsonb IS NULL AND metadata IS NOT NULL;`,
        'ALTER TABLE formations DROP COLUMN metadata;',
      ].join('\n'),
    });
  },
});
