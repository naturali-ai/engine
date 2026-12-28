import type { Sequelize } from '@ttoss/postgresdb';
import { initialize } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import {
  DELETING_PROJECT_SETTING,
  models,
  ROW_INVARIANTS,
  SCHEMA_SYNC_OPTIONS,
} from '../../../dist/index.cjs';
import {
  createEmptyDatabase,
  databaseConnection,
  dropDatabase,
} from './migrationFixtures';
import {
  AT_REST,
  FROZEN,
  IDLE,
  later,
  type Row,
  START,
} from './supervisionHistory';

jest.setTimeout(180_000);

const DATABASE = `naturali_engine_row_invariants_${process.pid}`;

const TABLES = Object.keys(ROW_INVARIANTS);

/** The tables whose rows stay; a formation only counts its writes. */
const KEPT = TABLES.filter((table) => {
  return !table.startsWith('formation');
});

let sequelize: Sequelize;
let projectId: number;
let kindVersionId: number;
let count = 0;

const run = async (sql: string) => {
  const [rows] = await sequelize.query(sql);
  return rows as Record<string, unknown>[];
};

const createProject = async (): Promise<number> => {
  count += 1;
  const project = await models.Project.create({ name: `p${count}` });
  return project.id;
};

const openSupervision = async (row: object = {}) => {
  count += 1;
  return models.Supervision.create({
    projectId,
    kindVersionId,
    kindKey: 'restock',
    subject: `item:${count}`,
    config: { limit: 3 },
    configSalt: 'salt',
    configDigest: 'config',
    createdAt: START,
    head: 'genesis',
    memory: { state: 'idle' },
    ...row,
  });
};

const EVALUATOR = 'control/9';

const createKind = async (args: {
  version: number;
  sender: 'actor' | 'clock';
}): Promise<number> => {
  const kind = await models.SupervisionKindVersion.create({
    projectId,
    key: 'restock',
    version: args.version,
    content: { evaluator: EVALUATOR, events: { any: { class: args.sender } } },
    digest: 'kind',
    createdAt: START,
  });
  return kind.id;
};

type Supervision = Awaited<ReturnType<typeof openSupervision>>;

/**
 * The next record of the supervision as it stands, but for what a case changes.
 */
const append = async (supervision: Supervision, row: Row = {}) => {
  await supervision.reload();
  const next = supervision.generation + 1;
  const { eventId, ...said } = {
    eventId: null,
    actionUntil: null,
    generation: next,
    recordGeneration: next,
    evaluator: EVALUATOR,
    prev: supervision.head,
    at: later(next),
    type: 'tick',
    status: 'IDLE',
    meaning: 'waits',
    effect: 'keeps',
    from: 'idle',
    to: 'idle',
    wakeAt: null,
    acts: false,
    projectId,
    supervisionId: supervision.publicId,
    memory: { state: 'idle' },
    seen: {},
    idCommitment: row.eventId ? 'commitment' : null,
    ...row,
  };
  await models.SupervisionRecord.create({
    supervisionId: supervision.id,
    projectId: said.projectId,
    generation: said.generation,
    eventId,
    record: {
      supervision_id: said.supervisionId,
      generation: said.recordGeneration,
      event: { type: said.type, id_commitment: said.idCommitment },
      evaluated_at: said.at,
      versions: { evaluator: said.evaluator },
      seen: said.seen,
      decision: {
        status: said.status,
        meaning: said.meaning,
        effect: said.effect,
        state_from: said.from,
        state_to: said.to,
        action_commitment: said.acts ? 'action' : null,
        action_until: said.actionUntil,
        wake_at: said.wakeAt,
      },
      prev: said.prev,
      digest: `digest-${said.generation}`,
    },
    principal: {},
    memory: said.memory,
    salts: {},
  });
  return supervision.reload();
};

const openStream = async (row: object = {}) => {
  count += 1;
  return models.ObservationStream.create({
    projectId,
    observerIdentity: 'meter',
    subject: `item:${count}`,
    name: 'stock.count',
    ...row,
  });
};

type Stream = Awaited<ReturnType<typeof openStream>>;

const observe = async (stream: Stream, streamSeq: number, row: object = {}) => {
  return models.Observation.create({
    projectId,
    streamId: stream.id,
    streamSeq,
    value: 3,
    valueSalt: 'salt',
    valueCommitment: 'commitment',
    observedAt: START,
    recordedAt: START,
    observerType: 'api_key',
    observerId: 'key',
    observerKind: 'service',
    observerIdentity: 'meter',
    observerSalt: 'salt',
    observerCommitment: 'commitment',
    requestDigest: 'digest',
    ...row,
  });
};

type Observation = Awaited<ReturnType<typeof observe>>;

const withdraw = async (reading: Observation, row: object = {}) => {
  const stream = await models.ObservationStream.findByPk(reading.streamId, {
    rejectOnEmpty: true,
  });
  return observe(stream, reading.streamSeq + 1, {
    value: null,
    withdrawsId: reading.id,
    ...row,
  });
};

const stop = async (project = projectId) => {
  return models.ActionStop.create({
    projectId: project,
    reason: 'wrong price list',
    createdBy: { id: 'user' },
    createdAt: START,
  });
};

/** One row in every table held here. */
const fill = async () => {
  await observe(await openStream(), 1);
  const supervision = await append(await openSupervision());
  await models.SupervisionWatch.create({
    supervisionId: supervision.id,
    projectId,
    subject: supervision.subject,
    name: 'stock.count',
  });
  await stop();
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

beforeEach(async () => {
  projectId = await createProject();
  kindVersionId = await createKind({ version: 1, sender: 'clock' });
});

afterAll(async () => {
  await sequelize?.close();
  await dropDatabase(DATABASE);
});

describe('the triggers in the database', () => {
  const inDatabase = async () => {
    const rows = await run(
      `SELECT c.relname || '.' || t.tgname AS name
         FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
        WHERE NOT t.tgisinternal AND t.tgenabled = 'O' ORDER BY 1`
    );
    return rows.map(({ name }) => {
      return name;
    });
  };

  const declared = TABLES.flatMap((table) => {
    const names = ROW_INVARIANTS[table].matchAll(
      /CREATE OR REPLACE TRIGGER (\w+)/g
    );
    return [...names].map(([, name]) => {
      return `${table}.${name}`;
    });
  }).sort();

  test('are the ones declared', async () => {
    expect(await inDatabase()).toEqual(declared);
  });

  test('fold a supervision in the snapshot of who asks', async () => {
    const rows = await run(
      `SELECT proname, provolatile FROM pg_proc
        WHERE proargtypes[0] = 'supervisions'::regtype ORDER BY 1`
    );
    expect(rows).toEqual([
      { proname: 'supervisions_at_rest', provolatile: 's' },
      { proname: 'supervisions_holds', provolatile: 's' },
      { proname: 'supervisions_next', provolatile: 's' },
    ]);
  });

  test('come back with the next sync', async () => {
    await run('DROP TRIGGER supervisions_follow ON supervisions');
    expect(await inDatabase()).not.toEqual(declared);

    await sequelize.sync(SCHEMA_SYNC_OPTIONS);

    expect(await inDatabase()).toEqual(declared);
  });
});

describe.each(KEPT)('%s', (table) => {
  beforeEach(fill);

  test.each([
    `DELETE FROM ${table}`,
    `TRUNCATE ${table} CASCADE`,
    `UPDATE ${table} SET project_id = project_id + 1`,
  ])('refuses %s', async (sql) => {
    const before = await run(`SELECT count(*) FROM ${table}`);
    expect(before).not.toEqual([{ count: '0' }]);

    await expect(run(sql)).rejects.toThrow(/is refused|only by its/);

    expect(await run(`SELECT count(*) FROM ${table}`)).toEqual(before);
  });
});

test('no row goes with its project unless the deletion names it', async () => {
  const other = await createProject();
  await stop(other);
  const deleteStops = async (named: number) => {
    return sequelize.transaction(async (transaction) => {
      await sequelize.query(
        `SELECT set_config('${DELETING_PROJECT_SETTING}', '${named}', true)`,
        { transaction }
      );
      await models.ActionStop.destroy({
        where: { projectId: other },
        transaction,
      });
    });
  };

  await expect(run(`DELETE FROM projects WHERE id = ${other}`)).rejects.toThrow(
    'is refused'
  );
  await expect(deleteStops(projectId)).rejects.toThrow('is refused');
  await deleteStops(other);

  expect(await models.ActionStop.count({ where: { projectId: other } })).toBe(
    0
  );
  // The setting ended with its transaction.
  await stop(other);
  await expect(
    models.ActionStop.destroy({ where: { projectId: other } })
  ).rejects.toThrow('is refused');
});

describe('a stream', () => {
  test('counts its observations', async () => {
    const stream = await openStream();
    await observe(stream, 1);
    await observe(stream, 2);

    expect((await stream.reload()).lastSeq).toBe(2);
  });

  test.each([1, 3])('at 1 refuses an observation at %i', async (seq) => {
    const stream = await openStream();
    await observe(stream, 1);

    await expect(observe(stream, seq)).rejects.toThrow();

    expect((await stream.reload()).lastSeq).toBe(1);
  });

  test('does not move without an observation', async () => {
    const stream = await openStream();
    await observe(stream, 1);
    await observe(stream, 2);

    for (const lastSeq of [1, 3]) {
      await stream.reload();
      await expect(stream.update({ lastSeq })).rejects.toThrow(
        'only by its next observation'
      );
    }
  });

  test('says since when it moved, until a sweep settles it', async () => {
    const stream = await openStream({ movedAt: START });
    expect((await stream.reload()).movedAt).toBeNull();
    await expect(stream.update({ movedAt: START })).rejects.toThrow(
      'only by its next observation'
    );
    await observe(await stream.reload(), 1);
    const { movedAt } = await stream.reload();
    expect(movedAt).toEqual(expect.any(Date));
    await observe(stream, 2);
    expect(await stream.reload()).toMatchObject({ lastSeq: 2, movedAt });

    for (const change of [
      { movedAt: START },
      { movedAt: null, subject: 'other' },
    ]) {
      await expect(stream.update(change)).rejects.toThrow(
        'only by its next observation'
      );
      await stream.reload();
    }
    await stream.update({ movedAt: null });
    expect(await stream.reload()).toMatchObject({ lastSeq: 2, movedAt: null });
    await observe(stream, 3);
    expect((await stream.reload()).movedAt).toEqual(expect.any(Date));
  });
});

test('a stream still moves once a release without `moved_at` is back', async () => {
  const stream = await openStream();
  const { sequelize } = stream;
  const [[{ body }]] = (await sequelize.query(
    `SELECT pg_get_functiondef('observation_streams_follow'::regproc) AS body`
  )) as unknown as [[{ body: string }]];
  // What that release installs: `follow` alone, blind to the column.
  await sequelize.query(`
    CREATE OR REPLACE FUNCTION observation_streams_follow() RETURNS trigger
    LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$`);
  try {
    await observe(stream, 1);
  } finally {
    await sequelize.query(body);
  }
  expect((await stream.reload()).movedAt).toEqual(expect.any(Date));
});

describe('a withdrawal', () => {
  const refused = 'observations.withdraws_id names no row';

  test('names a reading, and says nothing else', async () => {
    const stream = await openStream();
    const first = await observe(stream, 1);
    const second = await observe(stream, 2);

    for (const said of [
      { value: 3 },
      { revision: 'a' },
      { validUntil: later(9) },
      { causation: 'x' },
    ]) {
      await expect(withdraw(second, said)).rejects.toThrow(refused);
    }
    const withdrawal = await withdraw(second);
    await expect(withdraw(withdrawal)).rejects.toThrow(refused);

    await withdraw(first, { streamSeq: 4 });
    expect((await stream.reload()).lastSeq).toBe(4);
  });

  test('is the only one of its reading, by an index too', async () => {
    const reading = await observe(await openStream(), 1);
    await withdraw(reading);

    await expect(
      sequelize.transaction(async (transaction) => {
        await sequelize.query('SET LOCAL session_replication_role = replica', {
          transaction,
        });
        await sequelize.query(
          `INSERT INTO observations
           SELECT (jsonb_populate_record(o, jsonb_build_object(
                    'id', nextval('observations_id_seq'),
                    'public_id', 'again', 'stream_seq', 3))).*
             FROM observations o WHERE withdraws_id = ${reading.id}`,
          { transaction }
        );
      })
    ).rejects.toMatchObject({
      parent: { constraint: 'observations_withdraws_id_unique' },
    });
  });
});

test('one stream holds what an observer reads of one thing', async () => {
  const { subject } = await openStream();

  await expect(openStream({ subject })).rejects.toMatchObject({
    parent: { constraint: 'observation_streams_reading_unique' },
  });
});

describe('a stop', () => {
  const release = { releasedBy: { id: 'user' }, releasedAt: later(1) };

  test.each([{ releasedAt: later(1) }, { releasedBy: { id: 'user' } }])(
    'is not released by half: %j',
    async (half) => {
      const active = await stop();

      await expect(active.update(half)).rejects.toThrow(
        'only by its one release'
      );
    }
  );

  test('starts active, whatever its creator says', async () => {
    const active = await models.ActionStop.create({
      projectId,
      reason: 'wrong price list',
      createdBy: {},
      createdAt: START,
      ...release,
    });

    expect(await active.reload()).toMatchObject({
      releasedAt: null,
      releasedBy: null,
    });
  });

  test('is released once', async () => {
    const active = await stop();
    await active.update(release);

    await expect(active.update({ releasedAt: later(2) })).rejects.toThrow(
      'only by its one release'
    );
  });

  test('keeps its reason when released', async () => {
    const active = await stop();

    await expect(active.update({ ...release, reason: 'none' })).rejects.toThrow(
      'only by its one release'
    );
  });

  test('does not end another of the project', async () => {
    const [first, second] = [await stop(), await stop()];
    await first.update(release);

    expect((await second.reload()).releasedAt).toBeNull();
  });
});

describe('a row starts', () => {
  test('at rest, whatever its creator says of a supervision', async () => {
    const supervision = await openSupervision({
      generation: 7,
      status: 'OK',
      changedGeneration: 7,
      lastEvaluatedAt: later(9),
      lastActionGeneration: 7,
      lastSettleGeneration: 7,
      actionUntil: later(9),
      reviewGeneration: 7,
      stuckGeneration: 7,
      held: true,
      nextWakeAt: later(9),
      seenByClock: { stream: 7 },
      seenCount: 7,
      closedAt: later(9),
      wakeAttemptedAt: later(9),
    });

    expect(await supervision.reload()).toMatchObject({
      generation: 0,
      status: null,
      changedGeneration: 0,
      lastEvaluatedAt: new Date(START),
      lastActionGeneration: null,
      lastSettleGeneration: null,
      actionUntil: null,
      reviewGeneration: null,
      stuckGeneration: null,
      held: false,
      nextWakeAt: new Date(START),
      closedAt: null,
      wakeAttemptedAt: null,
      seenCount: 0,
      head: 'genesis',
    });
    expect(supervision.seenByClock).toEqual({});
  });

  test('at zero, whatever its creator says of a stream', async () => {
    const stream = await openStream({ lastSeq: 7 });

    expect((await stream.reload()).lastSeq).toBe(0);
  });

  test('pointing only at rows of its own project', async () => {
    const other = await createProject();
    const supervision = await openSupervision();
    const stream = await openStream();
    const reading = await observe(stream, 1);
    const elsewhere = await openStream({ projectId: other });
    const refused = 'names no row with the same project_id';

    await expect(openSupervision({ projectId: other })).rejects.toThrow(
      refused
    );
    await expect(append(supervision, { projectId: other })).rejects.toThrow(
      refused
    );
    await expect(
      models.SupervisionWatch.create({
        supervisionId: supervision.id,
        projectId: other,
        subject: 'item',
        name: 'stock.count',
      })
    ).rejects.toThrow(refused);
    await expect(observe(stream, 2, { projectId: other })).rejects.toThrow(
      refused
    );
    await expect(
      observe(elsewhere, 1, { projectId: other, withdrawsId: reading.id })
    ).rejects.toThrow(refused);
  });

  test('saying of a parent only what the parent says', async () => {
    const stream = await openStream();
    const elsewhere = await observe(await openStream(), 1);

    await expect(openSupervision({ kindKey: 'restok' })).rejects.toThrow(
      'supervisions.kind_version_id names no row with the same project_id, kind_key'
    );
    await expect(
      observe(stream, 1, { observerIdentity: 'somebody else' })
    ).rejects.toThrow(
      'observations.stream_id names no row with the same project_id, observer_identity'
    );
    await expect(
      observe(stream, 1, { withdrawsId: elsewhere.id })
    ).rejects.toThrow(
      'observations.withdraws_id names no row with the same project_id, stream_id'
    );
  });
});

test('a parent in the same statement is held to the project too', async () => {
  const other = await createProject();

  await expect(
    run(`WITH kind AS (
           INSERT INTO supervision_kind_versions
             (id, public_id, project_id, key, version, content, digest, created_at)
           VALUES (900001, 'k', ${other}, 'k', 1, '{}', 'd', now()))
         INSERT INTO supervisions
           (public_id, project_id, kind_version_id, kind_key, subject, config,
            config_salt, config_digest, created_at, head, memory)
         VALUES ('l', ${projectId}, 900001, 'k', 's', '{}', 's', 'd', now(),
                 'genesis', '{}')`)
  ).rejects.toThrow('names no row with the same project_id');
});

test('streams and observations number past 32 bits', async () => {
  await run(`SELECT setval('observation_streams_id_seq', 2147483647)`);
  const stream = await openStream();
  await run(`SELECT setval('observations_id_seq', 2147483647)`);
  const reading = await observe(stream, 1);

  const withdrawal = await withdraw(reading);

  expect(stream.id).toBe('2147483648');
  expect((await reading.reload()).streamId).toBe(stream.id);
  expect(reading.id).toBe('2147483648');
  expect((await withdrawal.reload()).withdrawsId).toBe(reading.id);
});

test('a deletion finds every row that points at another by an index', async () => {
  const unindexed = await run(
    `SELECT k.conrelid::regclass::text AS "table", a.attname AS "column"
       FROM pg_constraint k
       JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = k.conkey[1]
      WHERE k.contype = 'f' AND k.conrelid::regclass::text IN (${TABLES.map(
        (table) => {
          return `'${table}'`;
        }
      ).join()})
        AND NOT EXISTS (
          SELECT FROM pg_index i
           WHERE i.indrelid = k.conrelid AND i.indkey[0] = a.attnum
             AND i.indpred IS NULL)`
  );

  expect(unindexed).toEqual([]);
});

test('text a caller wrote is kept to the last space', async () => {
  const subject = `${'a'.repeat(300)}  `;
  const supervision = await openSupervision({ subject });

  expect((await supervision.reload()).subject).toBe(subject);
});

describe('a supervision follows its records', () => {
  test('in what each one decided', async () => {
    const supervision = await openSupervision();
    await append(supervision, {
      acts: true,
      eventId: 'one',
    });
    await append(supervision, { effect: 'settles', eventId: 'two' });
    await append(supervision, { memory: { state: 'done' } });

    expect(supervision).toMatchObject({
      generation: 3,
      head: 'digest-3',
      memory: { state: 'done' },
      lastEvaluatedAt: new Date(later(3)),
      lastActionGeneration: 1,
      lastSettleGeneration: 2,
      closedAt: null,
      config: { limit: 3 },
    });
  });

  test('in what it decided last, and when its memory last changed', async () => {
    const supervision = await openSupervision({
      memory: { state: 'idle', count: 1 },
    });
    await append(supervision, { memory: { count: 1, state: 'idle' } });
    expect(supervision).toMatchObject({ status: 'IDLE', changedGeneration: 0 });

    const memory = { state: 'idle', count: 2 };
    await append(supervision, { status: 'ACT', memory });
    await append(supervision, { status: 'HELD', memory });
    expect(supervision).toMatchObject({ status: 'HELD', changedGeneration: 2 });
  });

  test.each<[string, Row]>([
    ['skips a generation', { generation: 3 }],
    ['repeats a generation', { generation: 1 }],
    ['says another generation', { recordGeneration: 7 }],
    ['follows another record', { prev: 'genesis' }],
    ['goes back in time', { at: later(0) }],
    ['has no time', { at: '' }],
    ['is of another supervision', { supervisionId: 'sup_other' }],
    ['is of another evaluator', { evaluator: 'control/8' }],
    ['names no evaluator', { evaluator: null }],
    ['repeats an event', { eventId: 'one' }],
    ['is an actor to the replay alone', { eventId: 'x', idCommitment: null }],
    ['is an actor to the clock alone', { eventId: null, idCommitment: 'x' }],
  ])('and refuses one that %s', async (_, row) => {
    const supervision = await append(await openSupervision(), {
      eventId: 'one',
    });

    await expect(append(supervision, row)).rejects.toThrow();

    expect(await supervision.reload()).toMatchObject({
      generation: 1,
      head: 'digest-1',
    });
  });

  test.each([0, -1])(
    'and refuses one numbered %i at rest',
    async (generation) => {
      const supervision = await openSupervision();

      await expect(
        append(supervision, { generation, recordGeneration: generation })
      ).rejects.toThrow('is not the next');
    }
  );

  test('and two may share an instant', async () => {
    const supervision = await append(await openSupervision(), { at: later(1) });

    expect((await append(supervision, { at: later(1) })).generation).toBe(2);
  });

  test('until one closes it', async () => {
    const supervision = await append(await openSupervision(), {
      type: 'close',
      eventId: 'end',
    });
    expect(supervision.closedAt).toEqual(new Date(later(1)));

    await expect(append(supervision)).rejects.toThrow(
      'only by its next record'
    );
  });

  test.each([
    { memory: { state: 'busy' } },
    { config: { limit: 9 } },
    { nextWakeAt: null },
    { closedAt: later(1) },
    { held: true },
    { actionUntil: later(1) },
    { reviewGeneration: 1 },
    { stuckGeneration: 1 },
    { generation: 1 },
    { wakeAttemptedAt: later(1), head: 'other' },
  ])('and nobody else writes %j', async (change) => {
    const supervision = await openSupervision();

    await expect(supervision.update(change)).rejects.toThrow(
      'only by its next record'
    );
  });

  test('and a temporary table of the same name says nothing', async () => {
    const supervision = await append(await openSupervision());

    await expect(
      sequelize.transaction(async (transaction) => {
        await sequelize.query(
          `CREATE TEMP TABLE supervision_records ON COMMIT DROP AS
             SELECT supervision_id, 2 AS generation, memory,
                    record || '{"generation": 2, "prev": "digest-1"}' AS record
               FROM public.supervision_records
              WHERE supervision_id = ${supervision.id}`,
          { transaction }
        );
        await supervision.update({ generation: 2 }, { transaction });
      })
    ).rejects.toThrow('only by its next record');
  });

  test('but the sweep notes when it tried', async () => {
    const supervision = await openSupervision();
    await supervision.update({ wakeAttemptedAt: later(5) });

    expect(await supervision.reload()).toMatchObject({
      generation: 0,
      wakeAttemptedAt: new Date(later(5)),
    });
  });
});

/** What its creator gives, which no record changes, and the sweep's own. */
const UNFOLDED = new Set([
  'id',
  'publicId',
  'projectId',
  'kindVersionId',
  'kindKey',
  'subject',
  'config',
  'configSalt',
  'configDigest',
  'creator',
  'creatorSalt',
  'createdAt',
  'wakeAttemptedAt',
]);

const foldedOf = (supervision: Supervision): object => {
  const columns = Object.entries(supervision.toJSON()).filter(([name]) => {
    return !UNFOLDED.has(name);
  });
  return JSON.parse(JSON.stringify(Object.fromEntries(columns)));
};

/**
 * An audit folds the stored records again and refuses a row that holds another
 * answer. So if this fails, add the migration that folds every stored
 * supervision again, and freeze the new answer in the same change.
 */
describe('a changed fold needs a migration that folds the stored rows', () => {
  test('that hold what each record decided', async () => {
    const supervision = await openSupervision({ memory: IDLE });
    const rows = [foldedOf(await supervision.reload())];
    const expected: (typeof AT_REST)[] = [AT_REST];
    for (const [index, [record, changes]] of FROZEN.entries()) {
      const generation = index + 1;
      const last = expected[index];
      const { at = later(generation), memory = last.memory } = record;
      await append(supervision, { ...record, memory });
      rows.push(foldedOf(supervision));
      expected.push({
        ...last,
        generation,
        head: `digest-${generation}`,
        lastEvaluatedAt: at,
        ...changes,
      });
    }

    expect(rows).toEqual(expected);
  });

  test('that rest without a clock', async () => {
    kindVersionId = await createKind({ version: 2, sender: 'actor' });
    const supervision = await openSupervision({ memory: IDLE });

    expect(foldedOf(await supervision.reload())).toEqual({
      ...AT_REST,
      nextWakeAt: null,
    });
  });
});

describe('what wakes a supervision', () => {
  const actor = { eventId: 'actor' };
  const FAILED = { status: 'CONTROL_INVALID' };

  test('starts due, and only the clock consumes it', async () => {
    const supervision = await append(await openSupervision(), {
      ...actor,
      wakeAt: later(100),
      seen: { stream: 1 },
    });
    expect(supervision.nextWakeAt).toEqual(new Date(START));
    expect(supervision.seenByClock).toEqual({});

    await append(supervision, { wakeAt: later(100), seen: { stream: 1 } });
    expect(supervision.nextWakeAt).toEqual(new Date(later(100)));
    expect(supervision).toMatchObject({
      seenByClock: { stream: 1 },
      seenCount: 1,
    });
  });

  test('nothing does where the kind has no clock', async () => {
    kindVersionId = await createKind({ version: 2, sender: 'actor' });
    const supervision = await openSupervision();
    expect(supervision.nextWakeAt).toBeNull();
    await append(supervision, { ...actor, wakeAt: null });
    expect(supervision.nextWakeAt).toBeNull();
  });

  test('an actor brings it forward and never puts it off', async () => {
    const supervision = await append(await openSupervision(), {
      wakeAt: later(100),
    });

    await append(supervision, { eventId: 'late', wakeAt: later(200) });
    expect(supervision.nextWakeAt).toEqual(new Date(later(100)));
    await append(supervision, { eventId: 'none', wakeAt: null });
    expect(supervision.nextWakeAt).toEqual(new Date(later(100)));
    await append(supervision, { eventId: 'soon', wakeAt: later(50) });
    expect(supervision.nextWakeAt).toEqual(new Date(later(50)));
  });

  test('a clock with nothing ahead leaves none', async () => {
    const supervision = await append(await openSupervision(), { wakeAt: null });

    expect(supervision.nextWakeAt).toBeNull();
  });

  test('a clock that failed wakes when its record says, as any other', async () => {
    const supervision = await append(await openSupervision(), {
      wakeAt: later(100),
    });

    await append(supervision, { ...FAILED, wakeAt: later(50) });
    expect(supervision.nextWakeAt).toEqual(new Date(later(50)));
    await append(supervision, { ...FAILED, wakeAt: later(200) });
    expect(supervision.nextWakeAt).toEqual(new Date(later(200)));
    await append(supervision, FAILED);
    expect(supervision.nextWakeAt).toBeNull();
  });

  test('a stop holds the supervision until a clock decides otherwise', async () => {
    const supervision = await append(await openSupervision(), {
      ...actor,
      status: 'HELD',
    });
    expect(supervision.held).toBe(false);

    await append(supervision, { status: 'HELD' });
    expect(supervision.held).toBe(true);
    await append(supervision, { eventId: 'other' });
    expect(supervision.held).toBe(true);
    await append(supervision);
    expect(supervision.held).toBe(false);
  });
});

describe('an action is to be done', () => {
  const ordered = { state: 'ordered', entered_at: later(1), open_action: 1 };
  const act = { acts: true, actionUntil: later(9), memory: ordered };

  test('while the supervision stays where the action left it', async () => {
    const supervision = await append(await openSupervision(), act);
    expect(supervision.actionUntil).toEqual(new Date(later(9)));

    await append(supervision, { memory: { ...ordered, tries: 2 } });
    expect(supervision.actionUntil).toEqual(new Date(later(9)));
  });

  test.each([
    { ...ordered, state: 'review' },
    { ...ordered, entered_at: later(2) },
    { ...ordered, open_action: 0 },
  ])('and not once it is at %j', async (memory) => {
    const supervision = await append(await openSupervision(), act);

    expect((await append(supervision, { memory })).actionUntil).toBeNull();
  });
});

describe('a person is needed', () => {
  const FAILED = { status: 'CONTROL_INVALID' };
  const actor = { eventId: 'actor' };
  const inReview = { state: 'review', entered_at: later(1) };
  const asked = { status: 'LOOK', meaning: 'calls', memory: inReview };

  const review = async () => {
    const supervision = await append(await openSupervision(), asked);
    expect(supervision.reviewGeneration).toBe(1);
    return supervision;
  };

  test('from a call on, whatever only waits and by whatever name', async () => {
    const supervision = await review();
    for (const status of ['REVIEW', 'HELD', 'CONTROL_INVALID']) {
      await append(supervision, { status, memory: inReview });
      expect(supervision.reviewGeneration).toBe(1);
    }
    await append(supervision, asked);
    expect(supervision.reviewGeneration).toBe(5);
  });

  test.each<[string, Row]>([
    ['it is answered', { meaning: 'answers', memory: inReview }],
    ['it waits somewhere else', { from: 'review', to: 'judging' }],
    ['it is closed', { meaning: 'answers', memory: inReview, type: 'close' }],
  ])('until %s', async (_, row) => {
    const supervision = await append(await review(), { ...actor, ...row });

    expect(supervision.reviewGeneration).toBeNull();
  });

  test('while the clock cannot decide, since the first time', async () => {
    const supervision = await append(await openSupervision());
    await append(supervision, { ...actor, ...FAILED });
    expect(supervision.stuckGeneration).toBeNull();

    await append(supervision, FAILED);
    await append(supervision, FAILED);
    await append(supervision, { eventId: 'other' });
    expect(supervision.stuckGeneration).toBe(3);

    await append(supervision, { status: 'HELD' });
    await append(supervision, { status: 'HELD' });
    expect(supervision.stuckGeneration).toBe(6);

    await append(supervision, FAILED);
    expect(supervision.stuckGeneration).toBe(8);
    await append(supervision);
    expect(supervision.stuckGeneration).toBeNull();
  });

  test('and not once it is closed', async () => {
    const supervision = await append(await openSupervision(), FAILED);
    const end = { ...actor, type: 'close', status: 'CLOSED' };

    expect((await append(supervision, end)).stuckGeneration).toBeNull();
  });
});

test('one supervision is open per kind and subject', async () => {
  const supervision = await openSupervision();
  const again = { ...supervision.get(), id: undefined, publicId: undefined };
  await expect(models.Supervision.create(again)).rejects.toThrow();

  await append(supervision, { type: 'close', eventId: 'end' });

  await expect(models.Supervision.create(again)).resolves.toBeDefined();
});
