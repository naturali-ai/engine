import type { Sequelize } from '@ttoss/postgresdb';
import { initialize, Op } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { models, SCHEMA_SYNC_OPTIONS } from '../../../dist/index.cjs';
import {
  createEmptyDatabase,
  databaseConnection,
  dropDatabase,
} from './migrationFixtures';

jest.setTimeout(180_000);

const DATABASE = `naturali_engine_supervision_record_time_${process.pid}`;

const START = '2026-01-01T00:00:00.000Z';
const DECIDED = '2026-03-04T05:06:07.089Z';

let sequelize: Sequelize;
let count = 0;

const run = async (sql: string) => {
  const [rows] = await sequelize.query(sql);
  return rows as Record<string, unknown>[];
};

/** The first record of a new supervision, as every release writes it. */
const firstRecord = async (evaluatedAt: unknown) => {
  count += 1;
  const project = await models.Project.create({ name: `p${count}` });
  const kind = await models.SupervisionKindVersion.create({
    projectId: project.id,
    key: 'restock',
    version: 1,
    content: { evaluator: 'control/9', events: {} },
    digest: 'kind',
    createdAt: START,
  });
  const supervision = await models.Supervision.create({
    projectId: project.id,
    kindVersionId: kind.id,
    kindKey: 'restock',
    subject: 'item',
    config: {},
    configSalt: 'salt',
    configDigest: 'config',
    creatorCommitment: { kind: 'human', commitment: 'ana' },
    createdAt: START,
    head: 'genesis',
    memory: {},
  });
  return {
    supervisionId: supervision.id,
    projectId: project.id,
    generation: 1,
    record: {
      supervision_id: supervision.publicId,
      generation: 1,
      event: { type: 'tick', id_commitment: null },
      evaluated_at: evaluatedAt,
      versions: { evaluator: 'control/9' },
      seen: {},
      decision: { status: 'IDLE' },
      prev: 'genesis',
      digest: 'digest',
    },
    principal: {},
    memory: {},
    salts: {},
  };
};

/** By the columns of a release that does not know `evaluated_at`. */
const insertWithoutColumn = async (evaluatedAt: unknown) => {
  const row = await firstRecord(evaluatedAt);
  await sequelize.query(
    `INSERT INTO supervision_records (supervision_id, project_id, generation,
       record, principal, memory, salts)
     VALUES (:supervisionId, :projectId, 1, :record, '{}', '{}', '{}')`,
    { replacements: { ...row, record: JSON.stringify(row.record) } }
  );
  return row.supervisionId;
};

const timeOf = async (supervisionId: number) => {
  const row = await models.SupervisionRecord.findOne({
    where: { supervisionId },
    rejectOnEmpty: true,
  });
  return row.evaluatedAt;
};

const column = async () => {
  return run(
    `SELECT data_type, is_nullable, is_generated, generation_expression
       FROM information_schema.columns
      WHERE table_name = 'supervision_records'
        AND column_name = 'evaluated_at'`
  );
};

beforeAll(async () => {
  await createEmptyDatabase(DATABASE);
  const db = await initialize({
    models,
    createVectorExtension: true,
    logging: false,
    ...databaseConnection(),
    database: DATABASE,
  });
  sequelize = db.sequelize;
  await sequelize.sync(SCHEMA_SYNC_OPTIONS);
});

afterAll(async () => {
  await sequelize?.close();
  await dropDatabase(DATABASE);
});

test('a record is found by the time of its decision', async () => {
  const { supervisionId } = await models.SupervisionRecord.create(
    await firstRecord(DECIDED)
  );

  expect(await timeOf(supervisionId)).toEqual(new Date(DECIDED));
  const countBefore = async (time: Date) => {
    return models.SupervisionRecord.count({
      where: { supervisionId, evaluatedAt: { [Op.lt]: time } },
    });
  };
  expect(await countBefore(new Date(DECIDED))).toBe(0);
  expect(await countBefore(new Date(Date.parse(DECIDED) + 1))).toBe(1);
});

test('nobody writes another time beside the record', async () => {
  const row = await firstRecord(DECIDED);

  await expect(
    models.SupervisionRecord.create({ ...row, evaluatedAt: new Date(START) })
  ).rejects.toThrow('evaluated_at');
});

test('a release that does not know the column still inserts', async () => {
  const supervisionId = await insertWithoutColumn(DECIDED);

  expect(await timeOf(supervisionId)).toEqual(new Date(DECIDED));
});

test('a table that has records gains the column, once', async () => {
  const fresh = await column();
  expect(fresh).toMatchObject([{ is_generated: 'ALWAYS', is_nullable: 'NO' }]);
  await run('ALTER TABLE supervision_records DROP COLUMN evaluated_at');
  await run('DROP FUNCTION canonical_time(text)');
  const supervisionId = await insertWithoutColumn(DECIDED);
  const file = async () => {
    return run(`SELECT pg_relation_filenode('supervision_records')`);
  };

  await sequelize.sync(SCHEMA_SYNC_OPTIONS);

  expect(await column()).toEqual(fresh);
  expect(await timeOf(supervisionId)).toEqual(new Date(DECIDED));
  const written = await file();
  await sequelize.sync(SCHEMA_SYNC_OPTIONS);
  expect(await column()).toEqual(fresh);
  expect(await file()).toEqual(written);
});

describe.each([
  ['America/Sao_Paulo', 'SQL, DMY'],
  ['Asia/Tokyo', 'German, YMD'],
  ['UTC', 'Postgres, MDY'],
  // Postgres 18 reads the names a session gives its own zone before the known.
  ['<UTC>5<Z>5', 'ISO, MDY'],
  ['UTC-3', 'ISO, MDY'],
])('in a session of %s and %s', (zone, style) => {
  const timeHere = async (time: string | null) => {
    return sequelize.transaction(async (transaction) => {
      await sequelize.query(
        `SET LOCAL TimeZone = '${zone}'; SET LOCAL DateStyle = '${style}'`,
        { transaction }
      );
      const [rows] = await sequelize.query(
        'SELECT extract(epoch FROM canonical_time(:time)) * 1000 AS ms',
        { transaction, replacements: { time } }
      );
      return Number((rows as { ms: string }[])[0].ms);
    });
  };

  test('a time is the same', async () => {
    for (const time of [START, DECIDED, '9999-12-31T23:59:59.999Z']) {
      expect(await timeHere(time)).toBe(Date.parse(time));
    }
  });

  test.each([
    null,
    '',
    'now',
    'infinity',
    '2026-03-04',
    '03/04/2026',
    '2026-03-04T05:06:07.089',
    '2026-03-04T05:06:07Z',
    '2026-03-04T05:06:07.0891Z',
    '2026-03-04T05:06:07.089+00:00',
    '2026-03-04 05:06:07.089Z',
    '2026-02-30T00:00:00.000Z',
    '2026-03-04T24:00:00.000Z',
    '2026-03-04T05:06:60.000Z',
    '2026-03-04T05:06:07.089Z BC',
    '10000-01-01T00:00:00.000Z',
  ])('%p is refused', async (time) => {
    await expect(timeHere(time)).rejects.toThrow(/time|date/);
  });
});

test.each([undefined, '2026-03-04'])(
  'a record of the time %p is not kept',
  async (time) => {
    const row = await firstRecord(time);

    await expect(models.SupervisionRecord.create(row)).rejects.toThrow(
      'is no time of a record'
    );
  }
);
