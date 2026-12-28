import type { JsonObject, Kind } from '@naturali/control';
import { db } from 'src/db';
import { signToken } from 'src/lib/signedTokens';
import type { Response } from 'supertest';

import {
  createScopedPrincipal,
  setupProjectWithUsers,
} from '../../fixtures/bootstrap';
import { captureEvents } from '../../fixtures/eventCapture';
import { decodeJwtClaims } from '../../fixtures/jwtClaims';
import { pollFor } from '../../fixtures/poll';
import {
  conformanceKind,
  createServiceKey,
  sendAsHost,
  wake,
} from '../../fixtures/supervisions';
import { authenticatedTestClient, testClient } from '../../testClient';

const ACTIONS = [
  'supervisions:PublishSupervisionKind',
  'supervisions:ListSupervisionKinds',
  'supervisions:GetSupervisionKind',
  'supervisions:CreateSupervision',
  'supervisions:ListSupervisions',
  'supervisions:GetSupervision',
  'supervisions:SubmitSupervisionEvent',
  'supervisions:CreateActionStop',
  'supervisions:ListActionStops',
  'supervisions:GetActionStop',
  'supervisions:ReleaseActionStop',
];

const RESTOCK = conformanceKind('restock');
const FOUR_EYES = conformanceKind('four-eyes');

let seq = 0;
const unique = (prefix: string) => {
  seq += 1;
  return `${prefix}:${seq}`;
};

const bind = (id: string, type = 'user') => {
  return [{ type, id }];
};

type Answer = Pick<Response, 'body' | 'status'>;

const codeOf = ({ status, body }: Answer) => {
  return { status, code: body.error?.code };
};

describe('Supervisions', () => {
  let projectId: string;
  let otherProjectId: string;
  let adminToken: string;
  let noPermToken: string;
  /** Provisions, proposes, approves and reviews, each as another person. */
  let ana: { token: string; id: string };
  let bia: { token: string; id: string };
  let provisioner: { token: string; id: string };
  let meterKey: { id: string; key: string };

  const person = async (username: string) => {
    const token = await createScopedPrincipal({
      adminToken,
      projectId,
      username,
      actions: [...ACTIONS, 'api-keys:CreateApiKey', 'iam:CreateToken'],
    });
    return { token, id: String(decodeJwtClaims(token).publicId) };
  };

  const post = async (
    path: string,
    body: object,
    token = provisioner.token
  ): Promise<Answer> => {
    return authenticatedTestClient(token).post(`/api/v1${path}`).send(body);
  };

  const get = async (
    path: string,
    query: object = {},
    token = provisioner.token
  ): Promise<Answer> => {
    return authenticatedTestClient(token).get(`/api/v1${path}`).query(query);
  };

  const created = async (answer: Promise<Answer>) => {
    const { status, body } = await answer;
    expect({ status, error: body.error }).toEqual({ status: 201 });
    return body;
  };

  const lockWaiters = async () => {
    const [rows] = await db.sequelize.query(
      `SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`
    );
    return rows;
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'supervisions',
      policyActions: ACTIONS,
      createOtherProject: true,
    });
    ({ projectId, adminToken } = setup);
    otherProjectId = setup.otherProjectId as string;
    noPermToken = setup.noPermToken as string;
    ana = await person('supervisionsana');
    bia = await person('supervisionsbia');
    provisioner = await person('supervisionsprov');
    meterKey = await createServiceKey({
      adminToken,
      projectId,
      service: 'meter',
    });
    for (const content of [RESTOCK, FOUR_EYES]) {
      await created(
        post('/supervision-kinds', { project_id: projectId, content })
      );
    }
  }, 60_000);

  const restockConfig = (roles: object = {}) => {
    return {
      subject: unique('store'),
      min: 5,
      restock_level: 10,
      target: 20,
      lead_time: 3600,
      max_silence: 600,
      roles: {
        meter: bind('meter', 'service'),
        buyer: bind('buyer', 'service'),
        reviewer: bind(ana.id),
        provisioner: bind(provisioner.id),
        ...roles,
      },
    };
  };

  const fourEyesConfig = (changes: object = {}) => {
    return {
      subject: unique('repo'),
      n: 1,
      ttl: 3600,
      confirm_within: 3600,
      roles: {
        proposer: bind(ana.id),
        approver: [...bind(ana.id), ...bind(bia.id)],
        executor: bind('merger', 'service'),
        meter: bind('meter', 'service'),
        provisioner: bind(provisioner.id),
      },
      ...changes,
    };
  };

  const create = (key: string, config: object, token?: string) => {
    const kind = { key, version: 1 };
    return post(
      '/supervisions',
      { project_id: projectId, kind, config },
      token
    );
  };

  const restock = async () => {
    return created(create('restock', restockConfig()));
  };
  const fourEyes = async () => {
    return created(create('four-eyes', fourEyesConfig()));
  };

  const read = async (id: string) => {
    return (await get(`/supervisions/${id}`)).body;
  };

  const send = (
    id: string,
    event: {
      type: string;
      input?: object;
      id?: string;
      expected_generation?: number;
    },
    token = ana.token
  ) => {
    const { expected_generation = 0, ...sent } = event;
    return post(
      `/supervisions/${id}/events`,
      { event: { id: unique('event'), ...sent }, expected_generation },
      token
    );
  };

  const propose = (id: string, event: object = {}, token?: string) => {
    return send(
      id,
      { type: 'propose', input: { change: 'one' }, ...event },
      token
    );
  };

  const measure = async (body: JsonObject) => {
    return created(
      post(
        '/observations',
        {
          project_id: projectId,
          observed_at: new Date().toISOString(),
          ...body,
        },
        meterKey.key
      )
    );
  };

  const level = (subject: string, qty: number, changes: JsonObject = {}) => {
    const reading = { subject, name: 'stock.level', value: { qty } };
    return measure({ ...reading, ...changes });
  };

  const rowOf = async (id: string) => {
    return db.Supervision.findOne({
      where: { publicId: id },
      rejectOnEmpty: true,
    });
  };

  const recordsOf = async (id: string) => {
    const row = await rowOf(id);
    return db.SupervisionRecord.count({ where: { supervisionId: row.id } });
  };

  /** Holds the row, as an event being decided does, until `during` returns. */
  const whileHeld = async <T>(id: string, during: () => Promise<T>) => {
    return db.sequelize.transaction(async (transaction) => {
      await db.Supervision.findOne({
        where: { publicId: id },
        lock: true,
        transaction,
      });
      return during();
    });
  };

  describe('creation', () => {
    test('starts at rest, and is served as it was created', async () => {
      const config = restockConfig();
      const supervision = await created(create('restock', config));
      expect(supervision).toMatchObject({
        project_id: projectId,
        kind: { key: 'restock', version: 1 },
        subject: config.subject,
        config,
        generation: 0,
        state: 'normal',
        status: null,
        open_action: null,
        next_wake_at: supervision.created_at,
        last_evaluated_at: supervision.created_at,
        closed_at: null,
      });
      expect(await read(supervision.id)).toEqual(supervision);
    });

    test('watches the readings whose subject the config fixes', async () => {
      const { id, subject } = await restock();
      const row = await rowOf(id);
      const watches = await db.SupervisionWatch.findAll({
        where: { supervisionId: row.id },
      });
      expect(
        watches.map((watch) => {
          return [watch.subject, watch.name];
        })
      ).toEqual([[subject, 'stock.level']]);
    });

    test('409 while another of the kind is open for the subject', async () => {
      const { subject, id } = await restock();
      const config = { ...restockConfig(), subject };
      expect(codeOf(await create('restock', config))).toEqual({
        status: 409,
        code: 'SUPERVISION_SUBJECT_TAKEN',
      });
      const close = await send(id, { type: 'close' }, provisioner.token);
      expect(close.status).toBe(200);
      await created(create('restock', config));
    });

    test('422 for a config the kind does not accept', async () => {
      const res = await create('restock', { ...restockConfig(), min: 50 });
      expect(codeOf(res)).toEqual({
        status: 422,
        code: 'SUPERVISION_CONFIG_INVALID',
      });
      expect(res.body.error.meta.problems).toEqual([
        {
          code: 'INVARIANT_VIOLATED',
          path: '/config_invariants/0',
          message: expect.any(String),
        },
      ]);
    });

    test('a subject has as many characters as an index holds', async () => {
      const subject = (length: number) => {
        return '🧾'.repeat(length);
      };
      await created(
        create('restock', { ...restockConfig(), subject: subject(512) })
      );
      const long = { ...restockConfig(), subject: subject(513) };
      expect(codeOf(await create('restock', long))).toEqual({
        status: 422,
        code: 'SUPERVISION_CONFIG_INVALID',
      });
    });

    test('403 for who the config does not make a provisioner', async () => {
      const res = await create('restock', restockConfig(), ana.token);
      expect(codeOf(res)).toEqual({
        status: 403,
        code: 'SUPERVISION_ROLE_FORBIDDEN',
      });
    });

    test('404 for a version the project did not publish', async () => {
      const res = await post('/supervisions', {
        project_id: projectId,
        kind: { key: 'restock', version: 9 },
        config: restockConfig(),
      });
      expect(codeOf(res)).toEqual({ status: 404, code: 'RESOURCE_NOT_FOUND' });
    });

    test('422 once too many read the same observation', async () => {
      const config = restockConfig();
      const kind = await db.SupervisionKindVersion.findOne({
        where: { key: 'restock' },
        rejectOnEmpty: true,
      });
      await db.sequelize.query(
        `WITH opened AS (
           INSERT INTO supervisions (public_id, project_id, kind_version_id,
             kind_key, subject, config, config_salt, config_digest, created_at,
             head, memory, last_evaluated_at)
           SELECT 'sup_reader' || n, :project, :kind, 'restock',
                  'reader:' || n, '{}', 's', 'd', now(), 'h', '{}', now()
             FROM generate_series(1, 10000) AS n RETURNING id, project_id)
         INSERT INTO supervision_watches (supervision_id, project_id, subject, name)
         SELECT id, project_id, :subject, 'stock.level' FROM opened`,
        {
          replacements: {
            project: kind.projectId,
            kind: kind.id,
            subject: config.subject,
          },
        }
      );
      const res = await create('restock', config);
      expect(codeOf(res)).toEqual({
        status: 422,
        code: 'SUPERVISION_READERS_EXCEEDED',
      });
      expect(res.body.error.meta).toEqual({
        subject: config.subject,
        name: 'stock.level',
      });
    });
  });

  describe('roles held apart', () => {
    const INVALID = 'SUPERVISION_CONFIG_INVALID';

    const refused = async (
      key: string,
      config: object,
      code = 'SUPERVISION_ROLE_OVERLAP'
    ) => {
      const res = await create(key, config);
      expect(codeOf(res)).toEqual({ status: 422, code });
      return res.body.error.meta;
    };

    const ownKey = async (token: string) => {
      const res = await post(
        '/api-keys',
        { name: unique('key'), project_id: projectId },
        token
      );
      return (await created(Promise.resolve(res))).id as string;
    };

    test('two keys of one person are that person', async () => {
      const [meter, buyer] = [await ownKey(ana.token), await ownKey(ana.token)];
      const roles = {
        meter: bind(meter, 'api_key'),
        buyer: bind(buyer, 'api_key'),
        reviewer: bind(bia.id),
      };
      expect(await refused('restock', restockConfig(roles))).toEqual({
        roles: ['meter', 'buyer'],
      });
    });

    test('two keys of one service are that service', async () => {
      const buyer = await createServiceKey({
        adminToken,
        projectId,
        service: 'meter',
      });
      const roles = { buyer: bind(buyer.id, 'api_key') };
      expect(await refused('restock', restockConfig(roles))).toEqual({
        roles: ['meter', 'buyer'],
      });
    });

    test.each([
      ['the reviewer measures', { meter: 'ana' }],
      ['the provisioner measures', { meter: 'provisioner' }],
      ['the provisioner executes', { buyer: 'provisioner' }],
    ])('422 when %s', async (_, roles) => {
      const people = { ana, provisioner };
      const [[role, who]] = Object.entries(roles);
      const { id } = people[who as keyof typeof people];
      const config = restockConfig({ [role]: bind(id) });
      const { problems } = await refused('restock', config, INVALID);
      expect(JSON.stringify(problems)).toContain(`"/roles/${role}"`);
    });

    test("a service's key is its owner too, who can act with it", async () => {
      const key = await createServiceKey({
        adminToken,
        projectId,
        service: 'probe',
      });
      const roles = {
        buyer: bind(key.id, 'api_key'),
        provisioner: bind(String(decodeJwtClaims(adminToken).publicId)),
      };
      const res = await create('restock', restockConfig(roles), adminToken);
      expect(codeOf(res).code).toBe('SUPERVISION_ROLE_OVERLAP');
      expect(res.body.error.meta.roles).toEqual(['buyer', 'provisioner']);
    });

    test('a provisioner proposes only where a person must', async () => {
      const roles = FOUR_EYES.roles as Record<string, JsonObject>;
      const principal_kind = ['agent', 'human', 'service'];
      const proposer = { ...roles.proposer, principal_kind };
      const content = {
        ...FOUR_EYES,
        key: 'four-eyes-unattended',
        roles: { ...roles, proposer },
      };
      await created(
        post('/supervision-kinds', { project_id: projectId, content })
      );
      const { roles: bound } = fourEyesConfig();
      const config = fourEyesConfig({
        roles: { ...bound, proposer: bind(provisioner.id) },
      });
      await refused('four-eyes-unattended', config, INVALID);
      await created(
        create('four-eyes', { ...config, subject: unique('repo') })
      );
    });

    test('a provisioner may review, which only a person does', async () => {
      const reviewer = bind(provisioner.id);
      await created(create('restock', restockConfig({ reviewer })));
    });
  });

  describe('events', () => {
    test('an OAuth token of a person has no role that takes only people', async () => {
      const { id } = await fourEyes();
      const token = signToken({
        typ: 'oauth',
        claims: {
          publicId: ana.id,
          role: 'user',
          prj: projectId,
          scope: ACTIONS.join(' '),
        },
        expiresInSeconds: 60,
      });
      expect(codeOf(await propose(id, {}, token))).toEqual({
        status: 403,
        code: 'SUPERVISION_ROLE_FORBIDDEN',
      });
      expect((await propose(id, { id: 'hers' })).status).toBe(200);
      expect((await propose(id, { id: 'hers' }, token)).status).toBe(409);
    });

    test('records what it decided, and moves the supervision', async () => {
      const { id } = await fourEyes();
      const res = await propose(id, { id: 'first' });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        replayed: false,
        record: {
          generation: 1,
          event: {
            id: 'first',
            input: { change: 'one' },
            principal: {
              type: 'user',
              id: ana.id,
              kind: 'human',
              acts_for: null,
            },
          },
          action: null,
          record: {
            supervision_id: id,
            decision: { status: 'WAIT', reason: 'proposed' },
          },
        },
      });
      expect(await read(id)).toMatchObject({
        generation: 1,
        state: 'proposed',
        status: 'WAIT',
        head: res.body.record.record.digest,
        memory: res.body.record.memory,
      });
    });

    test('an action is decided, seen done, and confirmed by who measures', async () => {
      const { id, subject } = await fourEyes();
      await propose(id);
      const approved = await send(
        id,
        { type: 'approve', input: { proposal: 1 }, expected_generation: 1 },
        bia.token
      );
      expect(approved.body.record).toMatchObject({
        action: { proposal: 1 },
        record: { decision: { status: 'ACT' } },
      });
      expect((await read(id)).open_action).toBe(2);

      const effect = { subject, name: 'change.applied', value: true };
      await measure({ ...effect, causation: 'something else' });
      const waiting = await sendAsHost({ id });
      expect(waiting.record.record.decision.reason).toBe('awaiting_effect');

      await measure({ ...effect, causation: `supervision:${id}:2` });
      const { record } = (await sendAsHost({ id })).record;
      expect(record.decision).toMatchObject({ reason: 'executed' });
      expect(record.inputs[0].candidates).toHaveLength(1);
      expect(Object.values(record.seen)).toEqual([2]);
      expect(await read(id)).toMatchObject({
        state: 'idle',
        open_action: null,
      });
    });

    test('the event names the decision and carries none of its content', async () => {
      const { id } = await fourEyes();
      const events = await captureEvents({
        type: 'supervisions.decided',
        where: ({ resourceId }) => {
          return resourceId === id;
        },
        action: async () => {
          await propose(id);
        },
        settle: true,
      });
      const { head } = await read(id);
      expect(
        events.map(({ data }) => {
          return data;
        })
      ).toEqual([
        {
          id,
          project_id: projectId,
          generation: 1,
          digest: head,
          status: 'WAIT',
        },
      ]);
    });

    test('twelve equal deliveries in series record once', async () => {
      const { id } = await fourEyes();
      const replays = [];
      for (let delivery = 0; delivery < 12; delivery += 1) {
        const { body } = await propose(id, { id: 'same' });
        expect(body.record.generation).toBe(1);
        replays.push(body.replayed);
      }
      expect(replays).toEqual([false, ...Array(11).fill(true)]);
      expect(await recordsOf(id)).toBe(1);
    });

    test('twelve at once record once: the rest is busy or a replay', async () => {
      const { id } = await fourEyes();
      const event = { id: 'same' };
      const answers = await Promise.all(
        Array.from({ length: 12 }, () => {
          return propose(id, event);
        })
      );
      const fresh = answers.filter(({ body }) => {
        return body.replayed === false;
      });
      expect(fresh).toHaveLength(1);
      for (const answer of answers) {
        if (answer.status === 200) continue;
        expect(codeOf(answer)).toEqual({
          status: 409,
          code: 'SUPERVISION_BUSY',
        });
        expect(answer.body.error.meta.retry_after_ms).toBeGreaterThan(0);
      }
      expect((await propose(id, event)).body.replayed).toBe(true);
      expect(await recordsOf(id)).toBe(1);
    });

    test('ten distinct events of one generation have one winner', async () => {
      const { id } = await fourEyes();
      const attempt = async (eventId: string): Promise<Answer> => {
        const answer = await propose(id, { id: eventId });
        return codeOf(answer).code === 'SUPERVISION_BUSY'
          ? attempt(eventId)
          : answer;
      };
      const answers = await Promise.all(
        Array.from({ length: 10 }, (_, index) => {
          return attempt(`event-${index}`);
        })
      );
      const codes = answers.map((answer) => {
        return codeOf(answer).code ?? 'won';
      });
      expect(codes.sort()).toEqual([
        ...Array(9).fill('SUPERVISION_STALE'),
        'won',
      ]);
      expect(await recordsOf(id)).toBe(1);
    });

    test('409 for the id of another request, or of another sender', async () => {
      const { id } = await fourEyes();
      const event = { id: 'taken' };
      await propose(id, event);
      const reused = { status: 409, code: 'SUPERVISION_EVENT_REUSED' };
      const changed = { ...event, input: { change: 'two' } };
      expect(codeOf(await propose(id, changed))).toEqual(reused);
      expect(codeOf(await propose(id, event, bia.token))).toEqual(reused);
    });

    test('409 for the id of another event with the same input', async () => {
      const content = conformanceKind('four-eyes') as unknown as Kind;
      const { events, machine, roles } = content;
      const { default: otherwise = {} } = machine;
      events.reject = events.approve;
      otherwise.reject = otherwise.approve;
      roles.approver.events?.push('reject');
      content.key = 'may-reject';
      const registration = { project_id: projectId, content };
      await created(post('/supervision-kinds', registration));
      const { id } = await created(create(content.key, fourEyesConfig()));
      const event = { id: 'answer', input: { proposal: 1 } };
      expect((await send(id, { ...event, type: 'approve' })).status).toBe(200);
      const reused = await send(id, { ...event, type: 'reject' });
      expect(codeOf(reused).code).toBe('SUPERVISION_EVENT_REUSED');
    });

    test.each([
      ['an event of another role', 'propose', { change: 'one' }],
      ['closing by who does not provision', 'close', undefined],
      ['the event of the clock', 'tick', undefined],
    ])('403 without a record for %s', async (_, type, input) => {
      const { id } = await fourEyes();
      const res = await send(id, { type, input }, bia.token);
      expect(codeOf(res)).toEqual({
        status: 403,
        code: 'SUPERVISION_ROLE_FORBIDDEN',
      });
      expect(await recordsOf(id)).toBe(0);
    });

    test.each([
      ['no event of the kind', { type: 'unknown' }],
      ['an input out of its schema', { type: 'propose', input: { other: 1 } }],
      [
        'more than 16 KiB',
        { type: 'propose', input: { change: 'x'.repeat(16 * 1024) } },
      ],
    ])('400 without a record for %s', async (_, event) => {
      const { id } = await fourEyes();
      const res = await send(id, event);
      expect(codeOf(res)).toEqual({ status: 400, code: 'VALIDATION_FAILED' });
      expect(await recordsOf(id)).toBe(0);
    });

    test('409 when the clock of the database went back', async () => {
      const { id } = await fourEyes();
      await propose(id);
      const decideAt = async (lastEvaluatedAt: Date) => {
        const table = 'ALTER TABLE supervisions';
        await db.sequelize.query(`${table} DISABLE TRIGGER USER`);
        await db.Supervision.update(
          { lastEvaluatedAt },
          { where: { publicId: id } }
        );
        await db.sequelize.query(`${table} ENABLE TRIGGER USER`);
      };
      const last = new Date(Date.now() + 60_000);
      await decideAt(last);
      const res = await propose(id, { expected_generation: 1 });
      expect(codeOf(res)).toEqual({
        status: 409,
        code: 'SUPERVISION_CLOCK_REGRESSED',
      });
      const { meta } = res.body.error;
      expect(meta).toEqual({ last_evaluated_at: last.toISOString() });
      expect(await recordsOf(id)).toBe(1);
    });

    test('what the data makes impossible is recorded and changes nothing', async () => {
      const { id, subject } = await restock();
      await measure({ subject, name: 'stock.level', value: 'not a count' });
      const { record } = await sendAsHost({ id });
      expect(record.record.decision.status).toBe('CONTROL_INVALID');
      expect(await read(id)).toMatchObject({
        generation: 1,
        state: 'normal',
        status: 'CONTROL_INVALID',
      });
    });

    test('decides by a correction measured before what it corrects', async () => {
      const { id, subject } = await restock();
      const { id: withdraws } = await level(subject, 1);
      await measure({ subject, name: 'stock.level', withdraws });
      const observed_at = new Date(Date.now() - 60_000).toISOString();
      const corrected = await level(subject, 9, { observed_at });
      const { record } = (await sendAsHost({ id })).record;
      expect(record.inputs[0].chosen).toEqual([corrected.id]);
    });

    test('who may not observe never crowds out who may', async () => {
      const { id, subject } = await restock();
      await level(subject, 7);
      const row = await db.Observation.findOne({
        include: [
          { model: db.ObservationStream, as: 'stream', where: { subject } },
        ],
        rejectOnEmpty: true,
      });
      await db.sequelize.query(
        `WITH streams AS (
           INSERT INTO observation_streams
             (public_id, project_id, subject, name, observer_identity)
           SELECT 'obs_str_crowd' || n, :project, :subject, 'stock.level',
                  'other:' || n
             FROM generate_series(1, 70) AS n
           RETURNING id, project_id, observer_identity)
         INSERT INTO observations (public_id, project_id, stream_id, stream_seq,
           value, value_salt, value_commitment, observed_at, recorded_at,
           observer_type, observer_id, observer_kind, observer_identity,
           observer_salt, observer_commitment, request_digest)
         SELECT 'obs_crowd' || id, project_id, id, 1, '{"qty":1}', 's', 'c',
                now(), now(), 'user', observer_identity, 'service',
                observer_identity, 's', 'c', 'd'
           FROM streams`,
        { replacements: { project: row.projectId, subject } }
      );
      const { record } = await sendAsHost({ id });
      expect(record.record.decision.reason).toBe('level_ok');
      expect(Object.keys(record.record.seen)).toHaveLength(71);
    });
  });

  describe('stale and closing', () => {
    test('a decision that changed nothing makes no event stale', async () => {
      const { id, subject } = await restock();
      await level(subject, 1);
      expect((await sendAsHost({ id })).record.action).toEqual({
        order_up_to: 20,
      });
      for (let turn = 0; turn < 3; turn += 1) {
        await level(subject, 1);
        await sendAsHost({ id });
      }
      expect((await read(id)).generation).toBe(4);
      const event = { type: 'settle', input: { outcome: 'done', note: 'x' } };
      const early = await send(id, { ...event, expected_generation: 0 });
      expect(codeOf(early)).toEqual({ status: 409, code: 'SUPERVISION_STALE' });
      expect(early.body.error.meta).toEqual({ generation: 4 });
      const ahead = await send(id, { ...event, expected_generation: 5 });
      expect(codeOf(ahead).code).toBe('SUPERVISION_STALE');

      const settled = await send(id, { ...event, expected_generation: 1 });
      expect(settled.status).toBe(200);
    });

    test('closes for good, and never with an action open', async () => {
      const { id, subject } = await restock();
      await level(subject, 1);
      await sendAsHost({ id });
      const close = (expected_generation: number) => {
        const event = { type: 'close', expected_generation };
        return send(id, event, provisioner.token);
      };
      expect(codeOf(await close(1))).toEqual({
        status: 409,
        code: 'SUPERVISION_ACTION_OPEN',
      });
      await level(subject, 15);
      await sendAsHost({ id });
      expect((await close(2)).body.record.record.decision).toMatchObject({
        status: 'CLOSED',
      });
      const closed = await read(id);
      expect(closed).toMatchObject({ status: 'CLOSED', next_wake_at: null });
      expect(closed.closed_at).toBe(closed.last_evaluated_at);
      expect(codeOf(await close(3))).toEqual({
        status: 409,
        code: 'SUPERVISION_CLOSED',
      });
    });
  });

  describe('one busy supervision', () => {
    test('tells every actor to come back, and delays no other', async () => {
      const [busy, free] = [await fourEyes(), await fourEyes()];
      await whileHeld(busy.id, async () => {
        let isDone = false;
        const waited = pollFor({
          read: lockWaiters,
          pick: ({ length }) => {
            return length > 0 || isDone ? length : undefined;
          },
        });
        const [other, ...answers] = await Promise.all([
          propose(free.id),
          ...Array.from({ length: 20 }, () => {
            return propose(busy.id);
          }),
        ]).finally(() => {
          isDone = true;
        });
        expect(await waited).toBe(0);
        expect(other.status).toBe(200);
        for (const answer of answers) {
          expect(codeOf(answer).code).toBe('SUPERVISION_BUSY');
        }
      });
    });

    test('the clock waits its turn, and asks again whether it is due', async () => {
      const { id } = await fourEyes();
      await wake(id);
      let waiting: ReturnType<typeof wake> | undefined;
      const first = await rowOf(id);
      const row = await rowOf((await fourEyes()).id);
      await db.sequelize.transaction(async (transaction) => {
        await db.Supervision.findByPk(row.id, { lock: true, transaction });
        waiting = wake(row.publicId);
        await pollFor({
          read: async () => {
            return (await lockWaiters()).length;
          },
          pick: (waiters) => {
            return waiters === 1 || undefined;
          },
        });
        // The record the first one wrote, as the holder of the row writes it.
        const written = await db.SupervisionRecord.findOne({
          where: { supervisionId: first.id },
          rejectOnEmpty: true,
        });
        await db.SupervisionRecord.create(
          {
            ...written.get({ plain: true }),
            evaluatedAt: undefined,
            supervisionId: row.id,
            record: {
              ...written.record,
              supervision_id: row.publicId,
              prev: row.head,
              evaluated_at: row.createdAt.toISOString(),
            },
          },
          { transaction }
        );
      });
      expect(await waiting).toBeNull();
      expect(await recordsOf(row.publicId)).toBe(1);
    });

    test('and its limit ends with its transaction', async () => {
      const { id } = await fourEyes();
      await sendAsHost({ id });
      const limits = await Promise.all(
        Array.from({ length: 10 }, async () => {
          const [rows] = await db.sequelize.query(
            `SELECT current_setting('lock_timeout') AS lock_timeout`
          );
          return rows[0];
        })
      );
      expect(
        new Set(
          limits.map((limit) => {
            return JSON.stringify(limit);
          })
        )
      ).toEqual(new Set(['{"lock_timeout":"0"}']));
    });

    test('and no longer than a second', async () => {
      const { id } = await fourEyes();
      await whileHeld(id, async () => {
        await expect(wake(id)).rejects.toMatchObject({
          code: 'SUPERVISION_BUSY',
        });
      });
    });
  });

  describe('stops', () => {
    const stop = (token?: string) => {
      const body = { project_id: projectId, reason: 'wrong prices' };
      return created(post('/action-stops', body, token));
    };
    const release = (id: string, token?: string) => {
      return post(`/action-stops/${id}/release`, {}, token);
    };

    test('nothing acts while one of two is active', async () => {
      const { id, subject } = await restock();
      await level(subject, 1);
      const [first, second] = [await stop(meterKey.key), await stop()];
      expect(first).toMatchObject({
        reason: 'wrong prices',
        created_by: { type: 'service', id: 'meter', kind: 'service' },
        released_by: null,
        released_at: null,
      });

      const released = await release(first.id);
      expect(released.status).toBe(200);
      expect(released.body.released_by).toMatchObject({
        id: provisioner.id,
        kind: 'human',
      });
      const held = (await sendAsHost({ id })).record;
      expect(held.action).toBeNull();
      expect(held.record).toMatchObject({
        decision: { status: 'HELD' },
        stop: { id: second.id },
      });

      await release(second.id);
      const { record } = await sendAsHost({ id });
      expect(record.record).toMatchObject({
        decision: { status: 'ACT' },
        stop: null,
      });
      expect((await release(first.id, ana.token)).body).toEqual(released.body);
      const listed = await get('/action-stops', { project_id: projectId });
      expect(listed.body.data.slice(0, 2)).toEqual([
        (await get(`/action-stops/${second.id}`)).body,
        released.body,
      ]);
    });

    test('only a person releases one', async () => {
      const { id } = await stop();
      expect(codeOf(await release(id, meterKey.key))).toEqual({
        status: 403,
        code: 'SUPERVISION_ROLE_FORBIDDEN',
      });
      expect((await release(id)).status).toBe(200);
    });

    test('waits for the event being decided, and none acts after it', async () => {
      const { id } = await fourEyes();
      const { projectId: projectRow } = await db.Supervision.findOne({
        where: { publicId: id },
        rejectOnEmpty: true,
      });
      let stopping: ReturnType<typeof stop> | undefined;
      await db.sequelize.transaction(async (transaction) => {
        await db.sequelize.query(
          `SELECT pg_advisory_xact_lock_shared(${0x50a7_c012}, :id)`,
          { replacements: { id: projectRow }, transaction }
        );
        stopping = stop();
        await pollFor({
          read: lockWaiters,
          pick: (waiters) => {
            return waiters.length === 1 || undefined;
          },
        });
        expect(codeOf(await propose(id)).code).toBe('SUPERVISION_BUSY');
      });
      const { id: stopId } = await stopping!;
      await release(stopId);
    });
  });

  describe('reading', () => {
    test('filters by kind and subject', async () => {
      const { id, subject } = await fourEyes();
      await propose(id);
      const ids = async (query: object) => {
        const { body } = await get('/supervisions', {
          project_id: projectId,
          ...query,
        });
        return body.data.map((each: { id: string }) => {
          return each.id;
        });
      };
      expect(await ids({ subject })).toEqual([id]);
      expect(await ids({ subject, kind: 'four-eyes' })).toEqual([id]);
      expect(await ids({ subject, kind: 'restock' })).toEqual([]);
    });

    test('401 without a token, 403 or 404 out of reach', async () => {
      const { id } = await restock();
      const { status } = await testClient.get(`/api/v1/supervisions/${id}`);
      expect(status).toBe(401);
      for (const path of [`/supervisions/${id}`, '/supervisions/sup_none']) {
        expect((await get(path, {}, noPermToken)).status).toBe(404);
      }
      const elsewhere = { project_id: otherProjectId, content: RESTOCK };
      expect(codeOf(await post('/supervision-kinds', elsewhere))).toEqual({
        status: 403,
        code: 'FORBIDDEN',
      });
      const sent = await propose(id, {}, noPermToken);
      expect(sent.status).toBe(404);
    });
  });

  test('a forced deletion of the project takes everything', async () => {
    const admin = authenticatedTestClient(adminToken);
    const project = (
      await admin.post('/api/v1/projects').send({ name: 'supervised' })
    ).body.id;
    const adminId = String(decodeJwtClaims(adminToken).publicId);
    const scope = { project_id: project };
    await created(
      post('/supervision-kinds', { ...scope, content: RESTOCK }, adminToken)
    );
    const body = {
      ...scope,
      kind: { key: 'restock', version: 1 },
      config: restockConfig({ provisioner: bind(adminId) }),
    };
    const { id } = await created(post('/supervisions', body, adminToken));
    await sendAsHost({ id });
    await created(
      post('/action-stops', { ...scope, reason: 'over' }, adminToken)
    );
    const deletion = await admin.delete(
      `/api/v1/projects/${project}?force=true`
    );
    expect(deletion.status).toBe(204);
    expect(await db.Supervision.count({ where: { publicId: id } })).toBe(0);
  });
});
