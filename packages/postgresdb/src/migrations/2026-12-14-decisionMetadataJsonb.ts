import { defineMigration } from '@ttoss/postgresdb';

/**
 * `decisions.metadata` is a filtered bag, role `query` (README _JSON or
 * JSONB_), so `GET /decisions?metadata=` reads it by containment. `sync` never
 * changes a column's type. The previous release keeps working on `jsonb`: it
 * writes JSON text, which the column parses, and filters through a `::jsonb`
 * cast, which is a no-op here, so there is no old shape to contract.
 */
export const decisionMetadataJsonb = defineMigration({
  name: '2026-12-14-decision-metadata-jsonb',
  description:
    'decisions.metadata from json to jsonb, the filtered-bag storage, read by containment.',
  isApplied: async (context) => {
    if (!(await context.tableExists({ table: 'decisions' }))) return true;
    const [column] = await context.select<{ data_type: string }>({
      sql: `SELECT data_type FROM information_schema.columns
             WHERE table_schema = current_schema()
               AND table_name = 'decisions'
               AND column_name = 'metadata'`,
    });
    return column === undefined || column.data_type === 'jsonb';
  },
  up: async (context) => {
    context.say('converting decisions.metadata to jsonb');
    await context.run({
      sql: `ALTER TABLE decisions
              ALTER COLUMN metadata TYPE jsonb USING metadata::jsonb`,
    });
  },
});
