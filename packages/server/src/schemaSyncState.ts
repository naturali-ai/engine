import { createHash } from 'node:crypto';

import {
  ROW_INVARIANTS,
  SCHEMA_SYNC_OPTIONS,
} from '@naturali/engine-postgresdb';
import type { Sequelize } from '@ttoss/postgresdb';

import { syncSchemaWithAdvisoryLock } from './db';

/**
 * The last completed sync: what the models asked for and what the database
 * held after it. A sync reads the catalog four times per model, so one with
 * nothing to do still costs a small database minutes at its ceiling.
 */
export const SCHEMA_SYNC_STATE_TABLE = 'schema_sync_state';

type SyncState = { models: string; database: string };

/** The generator `sync` writes its DDL with; Sequelize leaves it untyped. */
type QueryGenerator = {
  attributesToSQL: (
    attributes: unknown,
    options: { context: 'createTable'; table: unknown }
  ) => Record<string, string>;
  addIndexQuery: (table: unknown, index: object) => unknown;
};

/** The indexes `sync` creates: `options.indexes` and any a column declares. */
type SyncedIndexes = { _indexes: object[] };

const digest = (value: unknown): string => {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
};

/** What a sync would write for every model, so no model change goes unseen. */
const modelsFingerprint = (sequelize: Sequelize): string => {
  const generator = sequelize.getQueryInterface()
    .queryGenerator as QueryGenerator;
  const tables = Object.values(sequelize.models).map((model) => {
    const table = model.getTableName();

    return [
      table,
      generator.attributesToSQL(model.getAttributes(), {
        context: 'createTable',
        table,
      }),
      // Copied: the generator completes the options it is given.
      (model as unknown as SyncedIndexes)._indexes.map((index) => {
        return generator.addIndexQuery(table, { ...index });
      }),
    ];
  });

  return digest([SCHEMA_SYNC_OPTIONS, tables, ROW_INVARIANTS]);
};

/** Every column, index, constraint, trigger, function and enum value of the schema. */
const DATABASE_SCHEMA_SQL = `
  WITH tables AS (
    SELECT c.oid, c.relname
      FROM pg_class c
     WHERE c.relnamespace = current_schema()::regnamespace
       AND c.relname IN (:tables)
  )
  SELECT md5(string_agg(line, E'\\n' ORDER BY line COLLATE "C")) AS digest
    FROM (
      SELECT concat_ws(' ', 'column', t.relname, a.attname,
                       format_type(a.atttypid, a.atttypmod), a.attnotnull,
                       pg_get_expr(d.adbin, d.adrelid)) AS line
        FROM tables t
        JOIN pg_attribute a
          ON a.attrelid = t.oid AND a.attnum > 0 AND NOT a.attisdropped
        LEFT JOIN pg_attrdef d ON d.adrelid = t.oid AND d.adnum = a.attnum
      UNION ALL
      SELECT concat_ws(' ', 'index', i.indisvalid, pg_get_indexdef(i.indexrelid))
        FROM tables t JOIN pg_index i ON i.indrelid = t.oid
      UNION ALL
      SELECT concat_ws(' ', 'constraint', t.relname, k.conname,
                       pg_get_constraintdef(k.oid))
        FROM tables t JOIN pg_constraint k ON k.conrelid = t.oid
      UNION ALL
      SELECT concat_ws(' ', 'trigger', g.tgenabled, pg_get_triggerdef(g.oid))
        FROM tables t
        JOIN pg_trigger g ON g.tgrelid = t.oid AND NOT g.tgisinternal
      UNION ALL
      SELECT concat_ws(' ', 'function', md5(pg_get_functiondef(p.oid)))
        FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
       WHERE p.pronamespace = current_schema()::regnamespace
         AND l.lanname = 'plpgsql'
      UNION ALL
      SELECT concat_ws(' ', 'enum', y.typname, e.enumsortorder, e.enumlabel)
        FROM pg_type y JOIN pg_enum e ON e.enumtypid = y.oid
       WHERE y.typnamespace = current_schema()::regnamespace
    ) AS lines
`;

const databaseFingerprint = async (sequelize: Sequelize): Promise<string> => {
  const [rows] = await sequelize.query(DATABASE_SCHEMA_SQL, {
    replacements: {
      tables: Object.values(sequelize.models).map((model) => {
        return model.tableName;
      }),
    },
  });

  return String((rows as { digest: string | null }[])[0]?.digest);
};

const readState = async (
  sequelize: Sequelize
): Promise<SyncState | undefined> => {
  const [presence] = await sequelize.query(
    'SELECT to_regclass(:table) IS NOT NULL AS present',
    { replacements: { table: SCHEMA_SYNC_STATE_TABLE } }
  );
  if (!(presence as { present: boolean }[])[0]?.present) return undefined;

  const [rows] = await sequelize.query(
    `SELECT models, database FROM ${SCHEMA_SYNC_STATE_TABLE}`
  );

  return (rows as SyncState[])[0];
};

const writeState = async (args: {
  sequelize: Sequelize;
  state: SyncState;
}): Promise<void> => {
  await args.sequelize.query(
    `CREATE TABLE IF NOT EXISTS ${SCHEMA_SYNC_STATE_TABLE} (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       models TEXT NOT NULL,
       database TEXT NOT NULL
     )`
  );
  await args.sequelize.query(
    `INSERT INTO ${SCHEMA_SYNC_STATE_TABLE} (id, models, database)
     VALUES (1, :models, :database)
     ON CONFLICT (id) DO UPDATE
       SET models = EXCLUDED.models, database = EXCLUDED.database`,
    { replacements: args.state }
  );
};

/**
 * Syncs unless the last completed sync was for these models and the database
 * still holds what it left. Anything else syncs: a changed model, a migration,
 * a change made by hand, a sync that failed halfway.
 */
export const syncSchemaIfChanged = async (args: {
  sequelize: Sequelize;
}): Promise<{ synced: boolean }> => {
  const { sequelize } = args;
  const models = modelsFingerprint(sequelize);
  const last = await readState(sequelize);

  if (
    last?.models === models &&
    last.database === (await databaseFingerprint(sequelize))
  ) {
    return { synced: false };
  }

  await syncSchemaWithAdvisoryLock({ sequelize });
  await writeState({
    sequelize,
    state: { models, database: await databaseFingerprint(sequelize) },
  });

  return { synced: true };
};
