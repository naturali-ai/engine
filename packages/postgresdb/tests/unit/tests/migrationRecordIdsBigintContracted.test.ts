import type { Sequelize } from '@ttoss/postgresdb';
import { createMigrationRunner } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { MIGRATIONS } from '../../../dist/index.cjs';
import { createDatabase, dropDatabase, selectRows } from './migrationFixtures';

jest.setTimeout(180_000);

const DATABASE = `naturali_engine_migration_record_ids_contracted_${process.pid}`;
const EXPAND = '2026-12-27-record-ids-bigint';
const NAME = '2026-12-28-record-ids-bigint-contracted';
const TABLES = [
  'audit_entries',
  'usage_events',
  'usage_components',
  'webhook_deliveries',
];

const runnerFor = (args: { client: Sequelize }) => {
  return createMigrationRunner({
    migrations: MIGRATIONS,
    sequelize: args.client,
    log: () => {
      return undefined;
    },
  });
};

/** The four tables as the release before the expand leaves them. */
const PREVIOUS_SCHEMA = `
CREATE TABLE audit_entries (id serial PRIMARY KEY, action varchar(255));
CREATE TABLE usage_events (id serial PRIMARY KEY, meter_type varchar(64));
CREATE TABLE usage_components (
  id serial PRIMARY KEY,
  usage_event_id integer NOT NULL REFERENCES usage_events (id)
    ON UPDATE CASCADE ON DELETE CASCADE,
  unit varchar(32));
CREATE INDEX usage_components_usage_event_id_idx
  ON usage_components (usage_event_id);
CREATE TABLE webhook_deliveries (id serial PRIMARY KEY, status varchar(16));`;

/** Rows at the 32-bit limit, the next id the last one it can number. */
const NEAR_LIMIT = `
INSERT INTO audit_entries (id, action) VALUES (2147483640, 'kept');
INSERT INTO usage_events (id, meter_type) VALUES (2147483640, 'kept');
INSERT INTO usage_components (id, usage_event_id, unit)
  VALUES (2147483640, 2147483640, 'kept');
INSERT INTO webhook_deliveries (id, status) VALUES (2147483640, 'kept');
SELECT setval('audit_entries_id_seq', 2147483647);
SELECT setval('usage_events_id_seq', 2147483647);
SELECT setval('usage_components_id_seq', 2147483647);
SELECT setval('webhook_deliveries_id_seq', 2147483647);`;

/** What the contract leaves: one table's schema, read from the catalog. */
const shapeOf = async (args: { client: Sequelize; table: string }) => {
  const { client, table } = args;
  const columns = await selectRows({
    client,
    sql: `SELECT column_name, data_type, is_nullable, column_default
            FROM information_schema.columns
           WHERE table_schema = current_schema() AND table_name = '${table}'
             AND column_name LIKE '%id%' ORDER BY column_name`,
  });
  // Postgres 18 records NOT NULL in pg_constraint; is_nullable covers it.
  const constraints = await selectRows({
    client,
    sql: `SELECT conname, contype::text, convalidated,
                 pg_get_constraintdef(oid) AS definition
            FROM pg_constraint
           WHERE conrelid = '${table}'::regclass AND contype <> 'n'
           ORDER BY conname`,
  });
  const sequence = await selectRows({
    client,
    sql: `SELECT s.data_type,
                 pg_get_serial_sequence('${table}', 'id') AS owned
            FROM information_schema.sequences s
           WHERE s.sequence_schema = current_schema()
             AND s.sequence_name = '${table}_id_seq'`,
  });
  const leftovers = await selectRows({
    client,
    sql: `SELECT tgname AS name FROM pg_trigger
           WHERE tgrelid = '${table}'::regclass AND NOT tgisinternal
          UNION ALL
          SELECT proname FROM pg_proc WHERE proname = '${table}_ids_bigint'`,
  });
  return { columns, constraints, sequence, leftovers };
};

const idColumn = (table: string) => {
  return {
    column_name: 'id',
    data_type: 'bigint',
    is_nullable: 'NO',
    column_default: `nextval('${table}_id_seq'::regclass)`,
  };
};

const primaryKey = (table: string) => {
  return {
    conname: `${table}_pkey`,
    contype: 'p',
    convalidated: true,
    definition: 'PRIMARY KEY (id)',
  };
};

const FOREIGN_KEY = {
  conname: 'usage_components_usage_event_id_fkey',
  contype: 'f',
  convalidated: true,
  definition:
    'FOREIGN KEY (usage_event_id) REFERENCES usage_events(id) ON UPDATE CASCADE ON DELETE CASCADE',
};

const expectContracted = async (args: { client: Sequelize }) => {
  const { client } = args;
  for (const table of TABLES) {
    const shape = await shapeOf({ client, table });
    const sequence = [{ data_type: 'bigint', owned: `public.${table}_id_seq` }];
    if (table === 'usage_components') {
      expect(shape).toEqual({
        columns: [
          idColumn(table),
          {
            column_name: 'usage_event_id',
            data_type: 'bigint',
            is_nullable: 'NO',
            column_default: null,
          },
        ],
        constraints: [primaryKey(table), FOREIGN_KEY],
        sequence,
        leftovers: [],
      });
    } else {
      expect(shape).toEqual({
        columns: [idColumn(table)],
        constraints: [primaryKey(table)],
        sequence,
        leftovers: [],
      });
    }
  }
  expect(
    await selectRows({
      client,
      sql: `SELECT indexname, indexdef FROM pg_indexes
             WHERE tablename = 'usage_components'
               AND indexname = 'usage_components_usage_event_id_idx'`,
    })
  ).toEqual([
    {
      indexname: 'usage_components_usage_event_id_idx',
      indexdef:
        'CREATE INDEX usage_components_usage_event_id_idx ON public.usage_components USING btree (usage_event_id)',
    },
  ]);
};

/** A row numbered past the 32-bit limit, written as the previous release does. */
const writePastLimit = async (args: { client: Sequelize }) => {
  await args.client.query(`
    INSERT INTO audit_entries (action) VALUES ('past');
    INSERT INTO usage_events (meter_type) VALUES ('past');
    INSERT INTO usage_components (usage_event_id, unit)
      SELECT id, 'past' FROM usage_events WHERE meter_type = 'past';
    INSERT INTO webhook_deliveries (status) VALUES ('past');`);
  return selectRows({
    client: args.client,
    sql: `SELECT c.id AS component_id, c.usage_event_id, e.id AS event_id
            FROM usage_components c JOIN usage_events e ON e.id = c.usage_event_id
           WHERE c.unit = 'past'`,
  });
};

const storageOf = async (args: { client: Sequelize }) => {
  return selectRows({
    client: args.client,
    sql: `SELECT relname, relfilenode FROM pg_class
           WHERE relname = ANY(ARRAY['${TABLES.join("','")}']) ORDER BY relname`,
  });
};

describe(NAME, () => {
  let client: Sequelize;
  let storageBefore: unknown[];

  beforeAll(async () => {
    client = await createDatabase(DATABASE);
    await client.query(PREVIOUS_SCHEMA + NEAR_LIMIT);
    await runnerFor({ client }).run({ names: [EXPAND] });
    // Rows the previous release wrote while the expand's backfill had passed.
    await client.query(`
      ALTER TABLE audit_entries DISABLE TRIGGER audit_entries_ids_bigint;
      INSERT INTO audit_entries (id, action) VALUES (5, 'unsynced');
      ALTER TABLE audit_entries ENABLE TRIGGER audit_entries_ids_bigint;`);
    storageBefore = await storageOf({ client });
    await runnerFor({ client }).run({ names: [NAME] });
  });

  afterAll(async () => {
    await client?.close();
    await dropDatabase(DATABASE);
  });

  test('swaps each 64-bit copy in under the old name, key, default and sequence', async () => {
    await expectContracted({ client });
  });

  test('rewrites no table', async () => {
    expect(await storageOf({ client })).toEqual(storageBefore);
  });

  test('keeps every stored id, a row the backfill missed included', async () => {
    expect(
      await selectRows({
        client,
        sql: `SELECT id, action FROM audit_entries ORDER BY id`,
      })
    ).toEqual([
      { id: '5', action: 'unsynced' },
      { id: '2147483640', action: 'kept' },
    ]);
    expect(
      await selectRows({
        client,
        sql: `SELECT id, usage_event_id FROM usage_components`,
      })
    ).toEqual([{ id: '2147483640', usage_event_id: '2147483640' }]);
  });

  test('numbers the next rows past the 32-bit limit', async () => {
    expect(await writePastLimit({ client })).toEqual([
      {
        component_id: '2147483648',
        usage_event_id: '2147483648',
        event_id: '2147483648',
      },
    ]);
  });

  test('deleting an event deletes its components', async () => {
    await client.query(`DELETE FROM usage_events WHERE meter_type = 'past'`);

    expect(
      await selectRows({
        client,
        sql: `SELECT count(*)::int AS left FROM usage_components WHERE unit = 'past'`,
      })
    ).toEqual([{ left: 0 }]);
  });

  test('re-running it is a no-op', async () => {
    const result = await runnerFor({ client }).run({ names: [NAME] });

    expect(result.applied).toEqual([]);
  });
});

describe(`${NAME} with the expand pending too`, () => {
  const database = `${DATABASE}_both`;
  let client: Sequelize;

  beforeAll(async () => {
    client = await createDatabase(database);
    await client.query(PREVIOUS_SCHEMA + NEAR_LIMIT);
  });

  afterAll(async () => {
    await client?.close();
    await dropDatabase(database);
  });

  test('runs after the expand and contracts what it copied', async () => {
    const result = await runnerFor({ client }).run({ names: [EXPAND, NAME] });

    expect(result.applied).toEqual([EXPAND, NAME]);
    await expectContracted({ client });
  });
});

describe(`${NAME} on tables the expand found empty`, () => {
  const database = `${DATABASE}_empty`;
  let client: Sequelize;

  beforeAll(async () => {
    client = await createDatabase(database);
    await client.query(PREVIOUS_SCHEMA);
    await runnerFor({ client }).run({ names: [EXPAND] });
    await client.query(NEAR_LIMIT);
    await runnerFor({ client }).run({ names: [NAME] });
  });

  afterAll(async () => {
    await client?.close();
    await dropDatabase(database);
  });

  test('widens each id in place', async () => {
    await expectContracted({ client });
    expect(await writePastLimit({ client })).toEqual([
      {
        component_id: '2147483648',
        usage_event_id: '2147483648',
        event_id: '2147483648',
      },
    ]);
  });
});
