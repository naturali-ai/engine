import { defineMigration } from '@ttoss/postgresdb';

/**
 * contract-of: 2026-12-14-decision-metadata-jsonb
 *
 * Backfills again any bag the trigger did not mirror, then drops the trigger,
 * its function and the `json` column `metadata`.
 */
export const decisionMetadataJsonbContracted = defineMigration({
  name: '2026-12-15-decision-metadata-jsonb-contracted',
  description:
    'Drops decisions.metadata (json) and the decisions_metadata_keep_equal trigger and function.',
  isApplied: async (context) => {
    if (!(await context.tableExists({ table: 'decisions' }))) return true;
    return !(await context.columnExists({
      table: 'decisions',
      column: 'metadata',
    }));
  },
  up: async (context) => {
    context.say('dropping decisions.metadata and its keep-equal trigger');
    // One string: the backfill and the drops land together.
    await context.run({
      sql: [
        'DROP TRIGGER IF EXISTS decisions_metadata_keep_equal ON decisions;',
        'DROP FUNCTION IF EXISTS decisions_metadata_keep_equal();',
        `UPDATE decisions SET metadata_jsonb = metadata::jsonb
          WHERE metadata_jsonb IS NULL AND metadata IS NOT NULL;`,
        'ALTER TABLE decisions DROP COLUMN metadata;',
      ].join('\n'),
    });
  },
});
