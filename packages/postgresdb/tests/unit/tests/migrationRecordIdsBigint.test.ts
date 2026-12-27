import type { Sequelize } from '@ttoss/postgresdb';
import { createMigrationRunner } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { MIGRATIONS } from '../../../dist/index.cjs';
import {
  connectTo,
  createDatabase,
  dropDatabase,
  selectRows,
} from './migrationFixtures';

jest.setTimeout(120_000);

const DATABASE = `naturali_engine_migration_record_ids_${process.pid}`;
const NAME = '2026-12-27-record-ids-bigint';

const runnerFor = (args: {
  client: Sequelize;
  log?: (message: string) => void;
}) => {
  return createMigrationRunner({
    migrations: MIGRATIONS,
    sequelize: args.client,
    log:
      args.log ??
      (() => {
        return undefined;
      }),
  });
};

/** The four tables as the previous release leaves them, ids near the limit. */
const PREVIOUS_SCHEMA = `
CREATE TABLE audit_entries (id serial PRIMARY KEY, action varchar(255));
CREATE TABLE usage_events (id serial PRIMARY KEY, meter_type varchar(64));
CREATE TABLE usage_components (
  id serial PRIMARY KEY,
  usage_event_id integer NOT NULL REFERENCES usage_events (id)
    ON UPDATE CASCADE ON DELETE CASCADE,
  unit varchar(32));
CREATE TABLE webhook_deliveries (id serial PRIMARY KEY, status varchar(16));
INSERT INTO audit_entries (id, action) VALUES (2147483640, 'kept');
INSERT INTO usage_events (id, meter_type) VALUES (2147483640, 'kept');
INSERT INTO usage_components (id, usage_event_id, unit)
  VALUES (2147483640, 2147483640, 'kept');
INSERT INTO webhook_deliveries (id, status) VALUES (2147483640, 'kept');
SELECT setval('audit_entries_id_seq', 2147483640);
SELECT setval('usage_events_id_seq', 2147483640);
SELECT setval('usage_components_id_seq', 2147483640);
SELECT setval('webhook_deliveries_id_seq', 2147483640);`;

const columnTypes = async (args: { client: Sequelize; table: string }) => {
  return selectRows({
    client: args.client,
    sql: `SELECT column_name, data_type FROM information_schema.columns
           WHERE table_schema = current_schema() AND table_name = '${args.table}'
             AND column_name LIKE '%id%' ORDER BY column_name`,
  });
};

describe(NAME, () => {
  let client: Sequelize;

  beforeAll(async () => {
    client = await createDatabase(DATABASE);
    await client.query(PREVIOUS_SCHEMA);
    await runnerFor({ client }).run({ names: [NAME] });
  });

  afterAll(async () => {
    await client?.close();
    await dropDatabase(DATABASE);
  });

  test('adds a 64-bit copy of each id beside the column the previous release keeps', async () => {
    expect(await columnTypes({ client, table: 'usage_components' })).toEqual([
      { column_name: 'id', data_type: 'integer' },
      { column_name: 'id_bigint', data_type: 'bigint' },
      { column_name: 'usage_event_id', data_type: 'integer' },
      { column_name: 'usage_event_id_bigint', data_type: 'bigint' },
    ]);
    for (const table of [
      'audit_entries',
      'usage_events',
      'webhook_deliveries',
    ]) {
      expect(await columnTypes({ client, table })).toEqual([
        { column_name: 'id', data_type: 'integer' },
        { column_name: 'id_bigint', data_type: 'bigint' },
      ]);
    }
  });

  test('copies every stored id', async () => {
    expect(
      await selectRows({
        client,
        sql: `SELECT id_bigint, usage_event_id_bigint FROM usage_components
               WHERE unit = 'kept'`,
      })
    ).toEqual([
      { id_bigint: '2147483640', usage_event_id_bigint: '2147483640' },
    ]);
    for (const table of [
      'audit_entries',
      'usage_events',
      'webhook_deliveries',
    ]) {
      expect(
        await selectRows({
          client,
          sql: `SELECT count(*)::int AS behind FROM ${table}
                 WHERE id_bigint IS DISTINCT FROM id`,
        })
      ).toEqual([{ behind: 0 }]);
    }
  });

  test('a row the previous release writes carries its 64-bit copy', async () => {
    await client.query(`
      INSERT INTO usage_events (meter_type) VALUES ('later');
      INSERT INTO usage_components (usage_event_id, unit)
        SELECT id, 'later' FROM usage_events WHERE meter_type = 'later';
      INSERT INTO audit_entries (action) VALUES ('later');
      INSERT INTO webhook_deliveries (status) VALUES ('later');`);

    expect(
      await selectRows({
        client,
        sql: `SELECT c.id_bigint = c.id AS id_copied,
                     c.usage_event_id_bigint = e.id AS event_copied
                FROM usage_components c
                JOIN usage_events e ON e.id = c.usage_event_id
               WHERE c.unit = 'later'`,
      })
    ).toEqual([{ id_copied: true, event_copied: true }]);
    for (const table of ['audit_entries', 'webhook_deliveries']) {
      expect(
        await selectRows({
          client,
          sql: `SELECT count(*)::int AS behind FROM ${table}
                 WHERE id_bigint IS DISTINCT FROM id`,
        })
      ).toEqual([{ behind: 0 }]);
    }
  });

  test('an id the previous release changes moves its copy, through the cascade too', async () => {
    await client.query(`
      INSERT INTO usage_events (id, meter_type) VALUES (17, 'moved');
      INSERT INTO usage_components (usage_event_id, unit) VALUES (17, 'moved');
      UPDATE usage_events SET id = 18 WHERE id = 17;`);

    expect(
      await selectRows({
        client,
        sql: `SELECT e.id_bigint AS event_id, c.usage_event_id_bigint AS component_event_id
                FROM usage_components c
                JOIN usage_events e ON e.id = c.usage_event_id
               WHERE c.unit = 'moved'`,
      })
    ).toEqual([{ event_id: '18', component_event_id: '18' }]);
  });

  test('re-running it is a no-op', async () => {
    const result = await runnerFor({ client }).run({ names: [NAME] });

    expect(result.applied).toEqual([]);
  });
});

describe(`${NAME} on a table in use`, () => {
  const database = `${DATABASE}_held`;
  let client: Sequelize;
  let holder: Sequelize;

  beforeAll(async () => {
    client = await createDatabase(database);
    await client.query(PREVIOUS_SCHEMA);
    holder = connectTo(database);
  });

  afterAll(async () => {
    await holder?.close();
    await client?.close();
    await dropDatabase(database);
  });

  test('gives way to an open transaction, then applies', async () => {
    const said: string[] = [];
    let release: () => void = () => {
      return undefined;
    };
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let holding: () => void = () => {
      return undefined;
    };
    const held = new Promise<void>((resolve) => {
      holding = resolve;
    });
    const transaction = holder.transaction(async (t) => {
      await holder.query('SELECT id FROM audit_entries', { transaction: t });
      holding();
      await released;
    });
    await held;

    const run = runnerFor({
      client,
      log: (message) => {
        said.push(message);
      },
    }).run({ names: [NAME] });
    // Longer than one bounded wait, so the migration gives way at least once.
    setTimeout(release, 4_000);
    const [result] = await Promise.all([run, transaction]);

    expect({
      applied: result.applied,
      gaveWay: said.some((message) => {
        return message.endsWith('in use by an open transaction, retrying');
      }),
    }).toEqual({ applied: [NAME], gaveWay: true });
  });
});
