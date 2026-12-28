import type { Sequelize } from '@ttoss/postgresdb';
import { initialize } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import {
  DELETING_PROJECT_SETTING,
  models,
  SCHEMA_SYNC_OPTIONS,
} from '../../../dist/index.cjs';
import {
  createEmptyDatabase,
  databaseConnection,
  dropDatabase,
} from './migrationFixtures';
import { later, START } from './supervisionHistory';

jest.setTimeout(180_000);

/** What the database lets go of a row, whoever asks. */

const DATABASE = `naturali_engine_content_erasure_${process.pid}`;

let sequelize: Sequelize;
let projectId: number;
let count = 0;

const run = async (sql: string) => {
  const [rows] = await sequelize.query(sql);
  return rows as Record<string, unknown>[];
};

const createSupervision = async () => {
  count += 1;
  const kind = await models.SupervisionKindVersion.create({
    projectId,
    key: 'restock',
    version: count,
    content: { evaluator: 'control/9' },
    digest: 'kind',
    createdAt: START,
  });
  const supervision = await models.Supervision.create({
    projectId,
    kindVersionId: kind.id,
    kindKey: 'restock',
    subject: `item:${count}`,
    config: { limit: 3 },
    configSalt: 'salt',
    configDigest: 'config',
    creator: { id: 'ana' },
    creatorSalt: 'salt',
    creatorCommitment: { kind: 'human', commitment: 'ana' },
    createdAt: START,
    head: 'genesis',
    memory: { state: 'idle' },
  });
  await models.SupervisionWatch.create({
    supervisionId: supervision.id,
    projectId,
    subject: supervision.subject,
    name: 'stock.count',
    observerIdentity: 'meter',
  });
  return supervision;
};

type Supervision = Awaited<ReturnType<typeof createSupervision>>;

const append = async (
  supervision: Supervision,
  said: { type?: string; meaning?: string; actionUntil?: string } = {}
) => {
  await supervision.reload();
  const { type = 'note', meaning = 'waits', actionUntil = null } = said;
  const generation = supervision.generation + 1;
  await models.SupervisionRecord.create({
    supervisionId: supervision.id,
    projectId,
    generation,
    eventId: `event-${generation}`,
    record: {
      supervision_id: supervision.publicId,
      generation,
      event: { type, id_commitment: 'commitment' },
      evaluated_at: later(generation),
      versions: { evaluator: 'control/9' },
      seen: {},
      decision: {
        status: 'OK',
        meaning,
        effect: actionUntil ? 'acts' : 'keeps',
        state_from: 'idle',
        state_to: 'idle',
        action_commitment: actionUntil && 'action',
        action_until: actionUntil,
        wake_at: null,
      },
      prev: supervision.head,
      digest: `digest-${generation}`,
    },
    input: { note: 'said' },
    principal: { id: 'ana' },
    action: actionUntil && { quantity: 3 },
    memory: { state: 'idle', count: generation },
    salts: {
      event_id: 'salt',
      input: 'salt',
      principal: 'salt',
      action: 'salt',
      memory: 'salt',
    },
  });
  return supervision.reload();
};

const observe = async () => {
  count += 1;
  const stream = await models.ObservationStream.create({
    projectId,
    observerIdentity: 'meter',
    subject: `item:${count}`,
    name: 'stock.count',
  });
  return models.Observation.create({
    projectId,
    streamId: stream.id,
    streamSeq: 1,
    value: 3,
    revision: 'a',
    causation: 'b',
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
    idempotencyKey: `once-${count}`,
    requestDigest: 'digest',
  });
};

const hold = () => {
  return models.LegalHold.create({
    projectId,
    reason: 'the case of the shelf',
    createdBy: { id: 'ana' },
    createdAt: START,
  });
};

const release = { releasedBy: { id: 'ana' }, releasedAt: later(1) };

const REDACTED = `content_redacted_at = '${later(60)}',
  content_redacted_by_principal_type = 'user',
  content_redacted_by_principal_id = 'ana'`;
const RECORD = `event_id = NULL, input = NULL, principal = NULL, action = NULL,
  memory = NULL, salts = NULL`;
const SUPERVISION = `config = NULL, config_salt = NULL,
  creator = NULL, creator_salt = NULL, memory = NULL`;
const OBSERVATION = `value_salt = NULL, value = NULL, revision = NULL,
  causation = NULL, observer_type = NULL, observer_id = NULL,
  observer_identity = NULL, observer_salt = NULL, idempotency_key = NULL`;

const eraseRecords = ({ id }: Supervision, set = `${RECORD}, ${REDACTED}`) => {
  return run(
    `UPDATE supervision_records SET ${set} WHERE supervision_id = ${id}`
  );
};

const eraseSupervision = (
  { id }: Supervision,
  set = `${SUPERVISION}, ${REDACTED}`
) => {
  return run(`UPDATE supervisions SET ${set} WHERE id = ${id}`);
};

/** The subject, by which it is found, goes last. */
const forget = ({ id }: Supervision) => {
  return run(`UPDATE supervisions SET subject = NULL WHERE id = ${id}`);
};

const isKept = (supervision: Supervision, given: object = {}) => {
  const said = { head: 'genesis', ...given };
  return run(
    `SELECT supervisions_holds(it, '${JSON.stringify(said)}') AS holds
       FROM supervisions it WHERE id = ${supervision.id}`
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

beforeEach(async () => {
  count += 1;
  ({ id: projectId } = await models.Project.create({ name: `p${count}` }));
});

afterAll(async () => {
  await sequelize?.close();
  await dropDatabase(DATABASE);
});

const nullOf = (set: string) => {
  return set.split(',').map((each) => {
    return each.trim();
  });
};

/** The erasure without one of its columns, and with one more. */
const wrongOf = (set: string, more: string[]) => {
  const columns = nullOf(set);
  return [
    ...columns.map((column, index) => {
      const others = columns.filter((_, at) => {
        return at !== index;
      });
      return [`all but ${column}`, others.join(', ')];
    }),
    ...more.map((change) => {
      return [`${change} too`, `${set}, ${change}`];
    }),
  ];
};

describe('a record', () => {
  test('lets its content go, and keeps what proves it', async () => {
    const supervision = await append(await createSupervision());
    const where = { supervisionId: supervision.id };
    const before = await models.SupervisionRecord.findOne({ where });

    await eraseRecords(supervision);

    const after = await models.SupervisionRecord.findOne({ where });
    expect(after?.get()).toEqual({
      ...before?.get(),
      eventId: null,
      input: null,
      principal: null,
      action: null,
      memory: null,
      salts: null,
      contentRedactedAt: new Date(later(60)),
      contentRedactedByPrincipalType: 'user',
      contentRedactedByPrincipalId: 'ana',
    });
  });

  test('says when', async () => {
    const supervision = await append(await createSupervision());
    await expect(eraseRecords(supervision, RECORD)).rejects.toThrow(
      'says when its content was erased'
    );
  });

  test.each(
    wrongOf(RECORD, [`record = '{}'`, 'generation = 7', 'stops_seen = 3'])
  )('refuses to erase %s', async (_, set) => {
    const supervision = await append(await createSupervision(), {
      actionUntil: later(9),
    });
    const erased = `${set}, ${REDACTED}`;
    await expect(eraseRecords(supervision, erased)).rejects.toThrow(
      /erased whole|is refused|still decides/
    );
  });

  const CONTENTS = ['event_id', 'input', 'principal', 'action', 'memory'];
  const without = (content: string) => {
    return `${content} = NULL, salts = (salts::jsonb - '${content}')::json`;
  };

  test.each(CONTENTS)(
    'of an erased supervision lets its %s go alone, and adds up',
    async (content) => {
      const supervision = await createSupervision();
      await append(supervision);
      await append(supervision, { actionUntil: later(9) });
      await append(supervision, { type: 'close' });
      const only = `${without(content)} WHERE generation = 2 AND supervision_id`;
      const eraseOne = () => {
        return run(
          `UPDATE supervision_records SET ${only} = ${supervision.id}`
        );
      };
      await expect(eraseOne()).rejects.toThrow('still decides');
      await eraseSupervision(supervision);
      await eraseOne();

      const record = await models.SupervisionRecord.findOne({
        where: { supervisionId: supervision.id, generation: 2 },
        rejectOnEmpty: true,
      });
      expect(Object.keys(record.salts ?? {}).sort()).toEqual(
        CONTENTS.filter((name) => {
          return name !== content;
        }).sort()
      );
      expect(record.contentRedactedAt).toBeNull();
      expect(await isKept(supervision)).toEqual([{ holds: true }]);
      await eraseRecords(supervision);
      expect(await isKept(supervision)).toEqual([{ holds: true }]);
    }
  );

  test.each([
    ['a content and leave its salt', 'input = NULL'],
    ['a salt and leave its content', without('input').split(', ')[1]],
    [
      'a content with the salt of another',
      "input = NULL, salts = (salts::jsonb - 'memory')::json",
    ],
    ['two at once', `${without('input')}, memory = NULL`],
  ])('refuses to erase %s', async (_, set) => {
    const supervision = await append(await createSupervision());
    await eraseSupervision(supervision);
    await expect(eraseRecords(supervision, set)).rejects.toThrow(
      /erased whole|is refused|still decides/
    );
  });

  test('takes no content back', async () => {
    const supervision = await append(await createSupervision());
    await eraseRecords(supervision);
    await expect(eraseRecords(supervision, `input = '{}'`)).rejects.toThrow(
      'is refused'
    );
  });
});

describe('an observation', () => {
  const erase = (id: string, set: string) => {
    return run(`UPDATE observations SET ${set} WHERE id = ${id}`);
  };

  test('lets its content go, and keeps what proves it', async () => {
    const reading = await observe();
    const before = reading.get({ plain: true });
    await erase(reading.id, `${OBSERVATION}, ${REDACTED}`);
    expect((await reading.reload()).get({ plain: true })).toEqual({
      ...before,
      valueSalt: null,
      value: null,
      revision: null,
      causation: null,
      observerType: null,
      observerId: null,
      observerIdentity: null,
      observerSalt: null,
      idempotencyKey: null,
      contentRedactedAt: new Date(later(60)),
      contentRedactedByPrincipalType: 'user',
      contentRedactedByPrincipalId: 'ana',
    });
  });

  test.each(
    wrongOf(OBSERVATION, [
      `value_commitment = 'other'`,
      'stream_seq = 7',
      `observer_kind = 'human'`,
    ])
  )('refuses to erase %s', async (_, set) => {
    const { id } = await observe();
    await expect(erase(id, `${set}, ${REDACTED}`)).rejects.toThrow(
      /erased whole|is refused|still decides/
    );
  });

  const OBSERVER = `observer_type = NULL, observer_id = NULL,
    observer_identity = NULL, observer_salt = NULL, idempotency_key = NULL,
    request_digest = NULL`;

  test('lets who observed go alone, and then the rest', async () => {
    const reading = await observe();
    await erase(reading.id, OBSERVER);
    expect(await reading.reload()).toMatchObject({
      value: 3,
      valueSalt: 'salt',
      observerId: null,
      observerSalt: null,
      requestDigest: expect.stringMatching(/^erased:/),
      contentRedactedAt: null,
    });
    await erase(reading.id, `${OBSERVATION}, ${REDACTED}`);
    expect((await reading.reload()).value).toBeNull();
  });

  test.each(
    wrongOf(OBSERVER, ['revision = NULL', `observer_commitment = 'other'`])
  )('refuses to forget who observed with %s', async (_, set) => {
    const { id } = await observe();
    await expect(erase(id, set)).rejects.toThrow(/erased whole|is refused|still decides/);
  });

  test('leaves its stream found by its subject once nobody observed', async () => {
    const { streamId } = await observe();
    const [stream] = await run(
      `UPDATE observation_streams SET observer_identity = NULL
        WHERE id = ${streamId} RETURNING subject, observer_identity AS code`
    );
    expect(stream).toEqual({
      subject: `item:${count}`,
      code: expect.stringMatching(/^erased:/),
    });
  });

  test('says when', async () => {
    const { id } = await observe();
    await expect(erase(id, OBSERVATION)).rejects.toThrow('says when');
  });

  test('leaves its stream a code that no other stream has', async () => {
    const readings = [await observe(), await observe()];
    const ids = readings.map(({ streamId }) => {
      return streamId;
    });
    await run(
      `UPDATE observation_streams SET subject = NULL, observer_identity = NULL
        WHERE id IN (${ids.join()})`
    );
    const streams = await models.ObservationStream.findAll({
      where: { id: ids },
    });
    const codes = streams.flatMap(({ subject, observerIdentity }) => {
      return [subject, observerIdentity];
    });
    expect(new Set(codes).size).toBe(4);
    for (const code of codes) expect(code).toMatch(/^erased:[0-9a-f-]{36}$/);
    await expect(
      run(`UPDATE observation_streams SET subject = 'x' WHERE id = ${ids[0]}`)
    ).rejects.toThrow('only by its next observation');
  });

  test.each(['subject = NULL', 'subject = NULL, last_seq = 9'])(
    'refuses a stream that says %s',
    async (set) => {
      const { streamId } = await observe();
      await expect(
        run(`UPDATE observation_streams SET ${set} WHERE id = ${streamId}`)
      ).rejects.toThrow('erased whole');
    }
  );
});

describe('a supervision', () => {
  const closed = async () => {
    const supervision = await append(await createSupervision());
    return append(supervision, { type: 'close' });
  };

  test('lets its content go, then what finds it, and still adds up', async () => {
    const supervision = await closed();
    const before = supervision.get({ plain: true });
    await expect(forget(supervision)).rejects.toThrow('has content left');
    await eraseSupervision(supervision);
    expect(await isKept(supervision)).toEqual([{ holds: true }]);
    await expect(forget(supervision)).rejects.toThrow('has content left');
    await eraseRecords(supervision);
    await forget(supervision);

    expect((await supervision.reload()).get({ plain: true })).toEqual({
      ...before,
      subject: expect.stringMatching(/^erased:[0-9a-f-]{36}$/),
      config: null,
      configSalt: null,
      creator: null,
      creatorSalt: null,
      memory: null,
      contentRedactedAt: new Date(later(60)),
      contentRedactedByPrincipalType: 'user',
      contentRedactedByPrincipalId: 'ana',
    });
    expect(await isKept(supervision)).toEqual([{ holds: true }]);
    expect(await isKept(supervision, { head: 'other' })).toEqual([
      { holds: false },
    ]);
  });

  test.each([
    `status = 'LATE'`,
    `next_wake_at = '${later(5)}'`,
    `closed_at = '${later(50)}'`,
    `action_until = '${later(50)}'`,
    `last_action_generation = 1`,
    `memory = '{}'`,
  ])('erased, does not add up with %s', async (change) => {
    const supervision = await closed();
    await eraseRecords(supervision);
    await eraseSupervision(supervision);
    await run(`BEGIN; SET LOCAL session_replication_role = replica;
      UPDATE supervisions SET ${change} WHERE id = ${supervision.id}; COMMIT`);
    expect(await isKept(supervision)).toEqual([{ holds: false }]);
  });

  test('keeps who erased it, whoever erases it again', async () => {
    const supervision = await createSupervision();
    await eraseSupervision(supervision);
    const again = `${SUPERVISION}, ${REDACTED.replace("'ana'", "'eve'")}`;
    await expect(eraseSupervision(supervision, again)).rejects.toThrow();
    await supervision.reload();
    expect(supervision.contentRedactedByPrincipalId).toBe('ana');
  });

  test('open, still adds up once its first records are erased', async () => {
    const supervision = await createSupervision();
    await append(supervision);
    await append(supervision, { actionUntil: later(50) });
    await append(supervision);
    await run(`UPDATE supervision_records SET ${RECORD}, ${REDACTED}
      WHERE supervision_id = ${supervision.id} AND generation < 3`);

    expect(await isKept(supervision)).toEqual([{ holds: true }]);
    for (const change of [
      'action_until = NULL',
      'changed_generation = 4',
      `memory = '{}'`,
    ]) {
      await run(`BEGIN; SET LOCAL session_replication_role = replica;
        UPDATE supervisions SET ${change} WHERE id = ${supervision.id}; COMMIT`);
      expect(await isKept(supervision)).toEqual([{ holds: false }]);
      await run(`BEGIN; SET LOCAL session_replication_role = replica;
        UPDATE supervisions SET action_until = '${later(50)}',
          changed_generation = 3, memory = '{"state":"idle","count":3}'
         WHERE id = ${supervision.id}; COMMIT`);
      expect(await isKept(supervision)).toEqual([{ holds: true }]);
    }
  });

  test('that was open ends there, with nothing to be done', async () => {
    const supervision = await append(await createSupervision(), {
      meaning: 'calls',
      actionUntil: later(999),
    });
    expect(supervision).toMatchObject({ closedAt: null, reviewGeneration: 1 });
    await eraseRecords(supervision);
    await eraseSupervision(supervision);

    expect(await supervision.reload()).toMatchObject({
      closedAt: new Date(later(60)),
      actionUntil: null,
      reviewGeneration: null,
    });
    expect(await isKept(supervision)).toEqual([{ holds: true }]);
    await expect(append(supervision)).rejects.toThrow(
      'only by its next record'
    );
  });

  test.each(
    wrongOf(SUPERVISION, [
      `config_digest = 'other'`,
      `head = 'other'`,
      'generation = 9',
      `creator_commitment = '{}'`,
      `closed_at = '${later(1)}'`,
    ])
  )('refuses to erase %s', async (_, set) => {
    const supervision = await closed();
    await eraseRecords(supervision);
    await expect(
      eraseSupervision(supervision, `${set}, ${REDACTED}`)
    ).rejects.toThrow(/erased whole|only by its next record/);
  });

  test('of the previous release leaves what commits to its creator', async () => {
    const supervision = await closed();
    await run(`BEGIN; SET LOCAL session_replication_role = replica;
      UPDATE supervisions SET creator_commitment = NULL
       WHERE id = ${supervision.id}; COMMIT`);
    await eraseRecords(supervision);
    await expect(eraseSupervision(supervision)).rejects.toThrow(
      'keeps what commits to its creator'
    );
    await eraseSupervision(
      supervision,
      `${SUPERVISION}, ${REDACTED}, creator_commitment = '{"kind":"human"}'`
    );
    expect(await supervision.reload()).toMatchObject({
      creator: null,
      creatorCommitment: { kind: 'human' },
    });
  });

  test('says when', async () => {
    const supervision = await closed();
    await eraseRecords(supervision);
    await expect(eraseSupervision(supervision, SUPERVISION)).rejects.toThrow(
      'says when'
    );
  });

  test('has its watches deleted only once nothing is found by them', async () => {
    const supervision = await closed();
    const unwatch = () => {
      return models.SupervisionWatch.destroy({
        where: { supervisionId: supervision.id },
      });
    };
    await expect(unwatch()).rejects.toThrow('is refused');
    await eraseSupervision(supervision);
    await expect(unwatch()).rejects.toThrow('is refused');
    await eraseRecords(supervision);
    expect(await unwatch()).toBe(1);
  });

  test('has who observes for it forgotten only once erased', async () => {
    const supervision = await closed();
    const unname = () => {
      return run(`UPDATE supervision_watches SET observer_identity = NULL
                   WHERE supervision_id = ${supervision.id}
                  RETURNING subject, observer_identity AS code`);
    };
    await expect(unname()).rejects.toThrow('still wakes');
    await eraseSupervision(supervision);
    expect(await unname()).toEqual([
      {
        subject: supervision.subject,
        code: expect.stringMatching(/^erased:[0-9a-f-]{36}$/),
      },
    ]);
  });
});

describe('a legal hold', () => {
  test('keeps every content of the project until it is released', async () => {
    const supervision = await append(await createSupervision(), {
      type: 'close',
    });
    const reading = await observe();
    const bare = await createSupervision();
    const active = await hold();
    const erasures = [
      () => {
        return eraseRecords(supervision);
      },
      () => {
        return eraseSupervision(bare);
      },
      () => {
        return run(`UPDATE observations SET ${OBSERVATION}, ${REDACTED}
                     WHERE id = ${reading.id}`);
      },
      () => {
        return run(`UPDATE observation_streams
                       SET subject = NULL, observer_identity = NULL
                     WHERE id = ${reading.streamId}`);
      },
    ];
    for (const erase of erasures) {
      await expect(erase()).rejects.toThrow('a legal hold keeps the content');
    }
    await active.update(release);
    for (const erase of erasures) await erase();
  });

  test('of another project keeps nothing here', async () => {
    const supervision = await append(await createSupervision());
    const here = projectId;
    ({ id: projectId } = await models.Project.create({ name: 'elsewhere' }));
    await hold();
    projectId = here;
    await eraseRecords(supervision);
  });

  test('goes with its project only once released', async () => {
    const active = await hold();
    const remove = () => {
      return sequelize.transaction(async (transaction) => {
        await sequelize.query(
          `SELECT set_config('${DELETING_PROJECT_SETTING}', '${projectId}', true)`,
          { transaction }
        );
        return models.LegalHold.destroy({ where: { projectId }, transaction });
      });
    };
    await expect(remove()).rejects.toThrow('is refused');
    await active.update(release);
    expect(await remove()).toBe(1);
  });
});

describe('a stop', () => {
  const stop = () => {
    return models.ActionStop.create({
      projectId,
      reason: 'ana said so',
      createdBy: { id: 'ana', identity: 'ana' },
      createdAt: START,
      idempotencyKey: 'once',
    });
  };
  const forgetting = (id: number, set: string) => {
    return run(`UPDATE action_stops SET ${set} WHERE id = ${id}`);
  };

  test('forgets why and who, and still stops until its release', async () => {
    const active = await stop();
    await forgetting(active.id, 'reason = NULL');
    await forgetting(active.id, 'created_by = NULL, idempotency_key = NULL');
    expect(await active.reload()).toMatchObject({
      reason: null,
      createdBy: null,
      releasedAt: null,
    });
    await active.update(release);
    await forgetting(active.id, 'released_by = NULL');
    expect(await active.reload()).toMatchObject({
      releasedBy: null,
      releasedAt: new Date(later(1)),
    });
  });

  test.each([
    'created_by = NULL',
    `reason = 'other'`,
    `reason = NULL, released_at = now()`,
  ])('refuses %s', async (set) => {
    const { id } = await stop();
    await expect(forgetting(id, set)).rejects.toThrow(/erased whole|release/);
  });
});

describe('names_in', () => {
  const namesIn = async (value: unknown) => {
    const [rows] = await sequelize.query('SELECT names_in(:value) AS names', {
      replacements: { value: JSON.stringify(value) },
    });
    return [...(rows as { names: string[] }[])[0].names].sort();
  };

  test.each([
    ['a text', 'usr_1', ['usr_1']],
    ['no text', { a: 1, b: null, c: [true] }, ['a', 'b', 'c']],
    [
      'who, wherever it is',
      { by: [{ id: '42', type: 'user' }] },
      ['42', 'by', 'id', 'type', 'user', 'user:42'],
    ],
    ['a key', { votes: { usr_1: 1 } }, ['usr_1', 'votes']],
    ['no text past what an index takes', 'x'.repeat(513), []],
  ])('says %s', async (_, value, names) => {
    expect(await namesIn(value)).toEqual(names);
  });
});
