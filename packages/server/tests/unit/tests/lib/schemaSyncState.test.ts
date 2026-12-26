import { ROW_INVARIANTS } from '@naturali/engine-postgresdb';
import type { Sequelize } from '@ttoss/postgresdb';
import * as dbModule from 'src/db';
import {
  SCHEMA_SYNC_STATE_TABLE,
  syncSchemaIfChanged,
} from 'src/schemaSyncState';

import { sequelize } from '../../setupTestsAfterEnv';

/** The list `sync` reads. */
const indexesOf = (name: string) => {
  const model = Object.values(sequelize.models).find((candidate) => {
    return candidate.tableName === name;
  });
  return (
    model as unknown as { _indexes: { name: string; fields: string[] }[] }
  )._indexes;
};

const present = async (sql: string): Promise<boolean> => {
  const [rows] = await sequelize.query(`SELECT EXISTS (${sql}) AS present`);
  return (rows as { present: boolean }[])[0].present;
};

const statementsOf = async (
  run: (client: Sequelize) => Promise<unknown>
): Promise<number> => {
  const query = jest.spyOn(sequelize, 'query');
  await run(sequelize);
  const { length } = query.mock.calls;
  query.mockRestore();
  return length;
};

describe('syncSchemaIfChanged', () => {
  // A full sync takes seconds to minutes on a busy shard: run it once, and
  // before each test only what the previous test left changed.
  beforeAll(async () => {
    await sequelize.query(`DROP TABLE IF EXISTS ${SCHEMA_SYNC_STATE_TABLE}`);
    expect(await syncSchemaIfChanged({ sequelize })).toEqual({ synced: true });
  });

  beforeEach(async () => {
    await syncSchemaIfChanged({ sequelize });
    expect(await syncSchemaIfChanged({ sequelize })).toEqual({
      synced: false,
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('reads the catalog once, not per model, when nothing changed', async () => {
    const statements = await statementsOf(async (client) => {
      expect(await syncSchemaIfChanged({ sequelize: client })).toEqual({
        synced: false,
      });
    });

    expect(statements).toBe(3);
  });

  test('syncs a model that changed', async () => {
    const indexes = indexesOf('secrets');
    indexes.push({ name: 'secrets_sync_state_probe_idx', fields: ['name'] });
    try {
      expect(await syncSchemaIfChanged({ sequelize })).toEqual({
        synced: true,
      });
      expect(
        await present(
          `SELECT 1 FROM pg_indexes WHERE indexname = 'secrets_sync_state_probe_idx'`
        )
      ).toBe(true);
    } finally {
      indexes.pop();
      await sequelize.query('DROP INDEX secrets_sync_state_probe_idx');
    }
  });

  test('puts back what the database lost, though no model changed', async () => {
    const [index] = indexesOf('secrets');
    await sequelize.query(`DROP INDEX "${index.name}"`);
    await sequelize.query('ALTER TABLE secrets DROP COLUMN encrypted_value');

    expect(await syncSchemaIfChanged({ sequelize })).toEqual({ synced: true });

    expect(
      await present(
        `SELECT 1 FROM pg_indexes WHERE indexname = '${index.name}'`
      )
    ).toBe(true);
    expect(
      await present(
        `SELECT 1 FROM information_schema.columns
          WHERE table_name = 'secrets' AND column_name = 'encrypted_value'`
      )
    ).toBe(true);
  });

  test.each([
    'DROP TRIGGER supervision_records_kept ON supervision_records',
    'ALTER TABLE supervision_records DISABLE TRIGGER supervision_records_kept',
    `CREATE OR REPLACE FUNCTION refuse_row_change() RETURNS trigger AS $$
       BEGIN RETURN OLD; END $$ LANGUAGE plpgsql`,
    `ALTER FUNCTION refuse_row_change() SET control.deleting_project = '1'`,
  ])('puts back the refusal lost to %s', async (sql) => {
    const refuses = async () => {
      const [rows] = await sequelize.query(
        `SELECT g.tgenabled, pg_get_functiondef(p.oid) FROM pg_trigger g
           JOIN pg_proc p ON p.oid = g.tgfoid
          WHERE g.tgname = 'supervision_records_kept'`
      );
      return rows;
    };
    const before = await refuses();
    expect(before).toHaveLength(1);
    await sequelize.query(sql);

    expect(await syncSchemaIfChanged({ sequelize })).toEqual({ synced: true });

    expect(await refuses()).toEqual(before);
  });

  test('puts back a function that a trigger calls', async () => {
    const definition = `SELECT pg_get_functiondef(
      'supervisions_next(supervisions)'::regprocedure) AS definition`;
    const [before] = await sequelize.query(definition);
    await sequelize.query(
      `CREATE OR REPLACE FUNCTION supervisions_next(it supervisions)
         RETURNS supervisions AS $$ BEGIN RETURN it; END $$ LANGUAGE plpgsql`
    );

    expect(await syncSchemaIfChanged({ sequelize })).toEqual({ synced: true });

    expect((await sequelize.query(definition))[0]).toEqual(before);
  });

  test('syncs when what a table refuses changed', async () => {
    const { supervisions } = ROW_INVARIANTS;
    ROW_INVARIANTS.supervisions = `${supervisions} -- changed`;
    try {
      expect(await syncSchemaIfChanged({ sequelize })).toEqual({
        synced: true,
      });
    } finally {
      ROW_INVARIANTS.supervisions = supervisions;
    }
  });

  test('a sync that failed is run again', async () => {
    await sequelize.query('CREATE INDEX sync_state_probe ON secrets (name)');
    const sync = jest
      .spyOn(dbModule, 'syncSchemaWithAdvisoryLock')
      .mockRejectedValueOnce(new Error('connection lost'));
    try {
      await expect(syncSchemaIfChanged({ sequelize })).rejects.toThrow(
        'connection lost'
      );
      expect(await syncSchemaIfChanged({ sequelize })).toEqual({
        synced: true,
      });
      expect(sync).toHaveBeenCalledTimes(2);
    } finally {
      await sequelize.query('DROP INDEX sync_state_probe');
    }
  });
});
