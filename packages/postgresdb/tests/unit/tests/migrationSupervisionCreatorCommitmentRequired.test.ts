import { createHash } from 'node:crypto';

import type { Sequelize } from '@ttoss/postgresdb';
import { createMigrationRunner } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { MIGRATIONS } from '../../../dist/index.cjs';
import { createDatabase, dropDatabase, selectRows } from './migrationFixtures';

jest.setTimeout(120_000);

const DATABASE = `naturali_engine_migration_creator_commitment_${process.pid}`;
const NAME = '2026-12-28-supervision-creator-commitment-required';
const SALT = '000102030405060708090a0b0c0d0eff';

const run = (client: Sequelize) => {
  return createMigrationRunner({
    migrations: MIGRATIONS,
    sequelize: client,
    log: () => {
      return undefined;
    },
  }).run({ names: [NAME] });
};

/** `canonical` is written by hand: the text the genesis was hashed over. */
const committing = (kind: string, canonical: string) => {
  const hash = createHash('sha256').update(Buffer.from(SALT, 'hex'));
  const commitment = `sha256s:${hash.update(canonical).digest('hex')}`;
  return JSON.stringify({ kind, commitment });
};

const ODD = 'é "q" \\ \u2028 \u0001\n\t\u007f 😀 </x>';
const KEPT = '{"kind":"human","commitment":"kept"}';

const ROWS = [
  {
    creator: { type: 'user', id: 'usr_1', kind: 'human', identity: 'usr_1' },
    made: committing(
      'human',
      '{"id":"usr_1","identity":"usr_1","type":"user"}'
    ),
  },
  {
    creator: {
      type: 'service',
      id: ODD,
      kind: 'service',
      identity: 'Zoë',
      acts_for: { type: 'end_user', id: ODD, kind: 'kept' },
    },
    made: committing(
      'service',
      `{"acts_for":{"id":${JSON.stringify(ODD)},"kind":"kept","type":"end_user"},"id":${JSON.stringify(ODD)},"identity":"Zoë","type":"service"}`
    ),
  },
  {
    creator: { type: 'a', id: '', kind: 'agent', identity: '', acts_for: null },
    made: committing(
      'agent',
      '{"acts_for":null,"id":"","identity":"","type":"a"}'
    ),
  },
  { creator: null, made: '{"kind":null,"commitment":""}' },
  { creator: { id: 'x', kind: 'human' }, commitment: KEPT, made: KEPT },
];

describe(NAME, () => {
  let client: Sequelize;

  beforeAll(async () => {
    client = await createDatabase(DATABASE);
    await client.query(`
      CREATE TABLE supervisions (
        id serial PRIMARY KEY, creator json, creator_salt text,
        creator_commitment json);
      CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'refused'; END $$;
      CREATE TRIGGER supervisions_refuse BEFORE UPDATE ON supervisions
        FOR EACH ROW EXECUTE FUNCTION refuse();
    `);
    for (const { creator, commitment = null } of ROWS) {
      await client.query(
        `INSERT INTO supervisions (creator, creator_salt, creator_commitment)
         VALUES (:creator, :salt, :commitment)`,
        {
          replacements: {
            creator: creator && JSON.stringify(creator),
            salt: creator && SALT,
            commitment,
          },
        }
      );
    }
  });

  afterAll(async () => {
    await client?.close();
    await dropDatabase(DATABASE);
  });

  test('fills what each genesis commits to, byte by byte, and requires it', async () => {
    expect((await run(client)).applied).toEqual([NAME]);

    const sql =
      'SELECT creator_commitment::text AS made FROM supervisions ORDER BY id';
    expect(await selectRows({ client, sql })).toEqual(
      ROWS.map(({ made }) => {
        return { made };
      })
    );
    await expect(
      client.query('INSERT INTO supervisions DEFAULT VALUES')
    ).rejects.toThrow('creator_commitment');
  });

  test('fills those of a release that says no creator', async () => {
    const older = `${DATABASE}_older`;
    const old = await createDatabase(older);
    try {
      await old.query(`CREATE TABLE supervisions (id integer PRIMARY KEY);
        INSERT INTO supervisions VALUES (1);`);
      expect((await run(old)).applied).toEqual([NAME]);
      const sql = 'SELECT creator_commitment FROM supervisions';
      expect(await selectRows({ client: old, sql })).toEqual([
        { creator_commitment: { kind: null, commitment: '' } },
      ]);
    } finally {
      await old.close();
      await dropDatabase(older);
    }
  });

  test('leaves the rows refusing a change', async () => {
    await expect(
      client.query('UPDATE supervisions SET creator = NULL')
    ).rejects.toThrow('refused');
  });

  test('re-running it is a no-op', async () => {
    expect((await run(client)).applied).toEqual([]);
  });
});
