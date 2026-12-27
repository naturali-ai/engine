import { defineMigration } from '@ttoss/postgresdb';

/**
 * A record says in its `decision.effect` that a person ended the action, so
 * nothing writes `supervision_records.settles`. Nullable, which keeps the
 * previous release, still writing it, working.
 */
export const supervisionRecordSettlesNullable = defineMigration({
  name: '2026-12-27-supervision-record-settles-nullable',
  description: 'Makes supervision_records.settles nullable; nothing writes it.',
  isApplied: async (context) => {
    if (!(await context.tableExists({ table: 'supervision_records' }))) {
      return true;
    }
    const [column] = await context.select<{ is_nullable: string }>({
      sql: `SELECT is_nullable FROM information_schema.columns
             WHERE table_schema = current_schema()
               AND table_name = 'supervision_records'
               AND column_name = 'settles'`,
    });
    return column?.is_nullable !== 'NO';
  },
  up: async (context) => {
    context.say('making supervision_records.settles nullable');
    await context.run({
      sql: 'ALTER TABLE supervision_records ALTER COLUMN settles DROP NOT NULL',
    });
  },
});
