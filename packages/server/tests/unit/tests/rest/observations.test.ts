import { createHash } from 'node:crypto';

import {
  canonicalJson,
  commitObservation,
  commitPrincipal,
  type Observation,
} from '@naturali/control';
import { db } from 'src/db';
import { lockForTransaction } from 'src/lib/advisoryLocks';
import { signToken } from 'src/lib/signedTokens';

import {
  createScopedPrincipal,
  setupProjectWithUsers,
} from '../../fixtures/bootstrap';
import { captureEvents } from '../../fixtures/eventCapture';
import { pollFor } from '../../fixtures/poll';
import { authenticatedTestClient, testClient } from '../../testClient';

const ACTIONS = [
  'observations:CreateObservation',
  'observations:ListObservations',
  'observations:GetObservation',
];

let seq = 0;

/** A subject no other test measures, so its stream starts empty. */
const newSubject = () => {
  seq += 1;
  return `sku:${seq}`;
};

const ago = (seconds: number) => {
  return new Date(Date.now() - seconds * 1000).toISOString();
};

/** `levels` lists, one inside the other. */
const nested = (levels: number): unknown[] => {
  return levels === 1 ? [] : [nested(levels - 1)];
};

describe('Observations', () => {
  let projectId: string;
  let otherProjectId: string;
  let userId: string;
  let adminToken: string;
  let userToken: string;
  let otherUserToken: string;
  let noPermToken: string;

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'observations',
      policyActions: [...ACTIONS, 'api-keys:CreateApiKey', 'iam:CreateToken'],
      createOtherProject: true,
    });
    ({ projectId, userId, adminToken, userToken } = setup);
    otherProjectId = setup.otherProjectId as string;
    noPermToken = setup.noPermToken as string;
    otherUserToken = await createScopedPrincipal({
      adminToken,
      projectId,
      username: 'observationsother',
      actions: ACTIONS,
    });
  }, 60_000);

  const post = (
    body: Record<string, unknown>,
    options: { token?: string; key?: string } = {}
  ) => {
    const request = authenticatedTestClient(options.token ?? userToken).post(
      '/api/v1/observations'
    );
    if (options.key) request.set('Idempotency-Key', options.key);
    return request.send({
      project_id: projectId,
      name: 'stock.on-hand',
      observed_at: ago(0),
      ...(body.withdraws ? {} : { value: 1 }),
      ...body,
    });
  };

  /** As an observer does: one told that the stream is busy sends it again. */
  const insist = (...args: Parameters<typeof post>) => {
    return pollFor({
      read: () => {
        return post(...args);
      },
      pick: (res) => {
        return res.body.error?.code === 'OBSERVATION_BUSY' ? undefined : res;
      },
    });
  };

  const record = async (
    body: Record<string, unknown>,
    options: { token?: string; key?: string } = {}
  ) => {
    const res = await post(body, options);
    expect({ status: res.status, error: res.body.error }).toEqual({
      status: 201,
      error: undefined,
    });
    return res.body;
  };

  const refusal = async (
    ...args: Parameters<typeof post>
  ): Promise<{ status: number; code: string }> => {
    const res = await post(...args);
    return { status: res.status, code: res.body.error?.code };
  };

  const list = (query: Record<string, unknown>, token = userToken) => {
    return authenticatedTestClient(token)
      .get('/api/v1/observations')
      .query({ project_id: projectId, ...query });
  };

  describe('POST /api/v1/observations', () => {
    test('records a reading as it was sent, and who sent it', async () => {
      const subject = newSubject();
      const body = {
        subject,
        name: 'stock.on-hand',
        revision: 'r1',
        value: { on_hand: 4, lots: [1, null, 'a'], camelCase: true },
        observed_at: '2026-01-02T03:04:05.678Z',
        valid_until: '2026-01-03T00:00:00.000Z',
        causation: 'supervision:sup_x:7',
      };
      const observation = await record(body);
      expect(observation).toEqual({
        ...body,
        id: expect.stringMatching(/^obs_/),
        srn: `srn:project/${projectId}/observation/${observation.id}`,
        content_redacted_at: null,
        content_redacted_by_principal_type: null,
        content_redacted_by_principal_id: null,
        content_redacted_by_acts_for: null,
        project_id: projectId,
        stream_id: expect.stringMatching(/^obs_str_/),
        stream_seq: 1,
        recorded_at: expect.any(String),
        withdraws: null,
        withdrawn_by: null,
        observer: { type: 'user', id: userId, kind: 'human', identity: userId },
        value_commitment: expect.stringMatching(/^sha256s:/),
      });
      expect(Date.parse(observation.recorded_at)).toBeGreaterThan(
        Date.now() - 60_000
      );
    });

    test('commits to what it answers, with salts it keeps', async () => {
      const observation = await record({ subject: newSubject(), value: 'x' });
      const row = await db.Observation.findOne({
        where: { publicId: observation.id },
        rejectOnEmpty: true,
      });
      const {
        id: observation_id,
        srn: _srn,
        project_id: _project,
        withdrawn_by: _withdrawn,
        observer,
        value_commitment,
        content_redacted_at: _erased,
        content_redacted_by_principal_type: _type,
        content_redacted_by_principal_id: _id,
        content_redacted_by_acts_for: _actsFor,
        ...body
      } = observation;
      expect(
        commitObservation({
          body: { observation_id, ...body },
          salt: Buffer.from(String(row.valueSalt), 'hex'),
        })
      ).toBe(value_commitment);
      expect(
        commitPrincipal({
          principal: observer as Observation['observer'],
          salt: Buffer.from(String(row.observerSalt), 'hex'),
        })
      ).toBe(row.observerCommitment);
    });

    test('null is a confirmed absence, and no value is a refusal', async () => {
      const absent = await record({ subject: newSubject(), value: null });
      expect(absent.value).toBeNull();
      expect(
        await refusal({ subject: newSubject(), value: undefined })
      ).toEqual({ status: 400, code: 'VALIDATION_FAILED' });
    });

    test('a time in another offset is recorded as the same instant', async () => {
      const observation = await record({
        subject: newSubject(),
        observed_at: '2026-01-02T00:30:00-03:00',
      });
      expect(observation.observed_at).toBe('2026-01-02T03:30:00.000Z');
    });

    test('readings of one millisecond take distinct places', async () => {
      const subject = newSubject();
      const observed_at = ago(1);
      const readings = await Promise.all(
        Array.from({ length: 12 }, (_, value) => {
          return insist({ subject, observed_at, value });
        })
      );
      const places = readings.map(({ body }) => {
        return body.stream_seq;
      });
      expect(
        places.sort((left, right) => {
          return left - right;
        })
      ).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    });

    test('two observers have two streams, and one never delays the other', async () => {
      const subject = newSubject();
      const mine = await record({ subject });
      const theirs = await record(
        { subject, observed_at: ago(60) },
        { token: otherUserToken }
      );
      expect(theirs.stream_seq).toBe(1);
      expect(theirs.stream_id).not.toBe(mine.stream_id);
    });

    test('a deletion of the project waits for a write already made', async () => {
      const admin = authenticatedTestClient(adminToken);
      const project = await admin
        .post('/api/v1/projects')
        .send({ name: 'observations deleted' });
      const subject = newSubject();
      const reading = { subject, project_id: project.body.id };
      await record(reading);
      const statusOf = ({ status }: { status: number }) => {
        return status;
      };
      let deletion = Promise.resolve(0);
      const create = db.Observation.create.bind(db.Observation);
      const held = jest
        .spyOn(db.Observation, 'create')
        .mockImplementationOnce(async (...args) => {
          deletion = admin
            .delete(`/api/v1/projects/${project.body.id}?force=true`)
            .then(statusOf);
          await pollFor({
            read: async () => {
              const [rows] = await db.sequelize.query(
                `SELECT 1 FROM pg_stat_activity
                 WHERE datname = current_database() AND wait_event_type = 'Lock'`
              );
              return rows.length;
            },
            pick: (waiters) => {
              return waiters === 1 || undefined;
            },
          });
          return create(...args);
        });
      const write = statusOf(await post(reading));
      expect(held).toHaveBeenCalled();
      held.mockRestore();
      expect([write, await deletion]).toEqual([201, 204]);
    });

    test('a write during a deletion of the project is refused at once', async () => {
      const { id: projectRow } = await db.Project.findOne({
        where: { publicId: projectId },
        rejectOnEmpty: true,
      });
      await db.sequelize.transaction(async (transaction) => {
        await lockForTransaction({
          sequelize: db.sequelize,
          transaction,
          namespace: 'projectDeletion',
          id: projectRow as number,
        });
        const res = await post({ subject: newSubject() });
        expect(res.status).toBe(404);
        expect(res.body.error).toMatchObject({
          code: 'RESOURCE_NOT_FOUND',
          message: `Project '${projectId}' not found.`,
        });
      });
    });

    test('a plain deletion is refused by what was written since it counted none', async () => {
      const admin = authenticatedTestClient(adminToken);
      const project = await admin
        .post('/api/v1/projects')
        .send({ name: 'observations first' });
      const count = jest
        .spyOn(db.ObservationStream, 'count')
        .mockImplementationOnce(async () => {
          await record({ subject: newSubject(), project_id: project.body.id });
          return 0;
        });
      const deletion = await admin.delete(
        `/api/v1/projects/${project.body.id}`
      );
      count.mockRestore();
      expect(deletion.status).toBe(409);
      expect(deletion.body.error.code).toBe('PROJECT_HAS_DEPENDENTS');
    });

    test('409 in a stream another is writing, so that nobody holds a connection', async () => {
      const subject = newSubject();
      const { stream_id } = await record({ subject });
      await db.sequelize.transaction(async (transaction) => {
        await db.ObservationStream.findOne({
          where: { publicId: stream_id },
          lock: true,
          transaction,
        });
        const sent = performance.now();
        const res = await post({ subject });
        expect(performance.now() - sent).toBeLessThan(5000);
        expect(res.status).toBe(409);
        expect(res.body.error).toMatchObject({
          code: 'OBSERVATION_BUSY',
          meta: { retry_after_ms: 50 },
        });
        await record({ subject: newSubject() });
      });
      expect((await record({ subject })).stream_seq).toBe(2);
    });

    test('409 for a reading older than the last', async () => {
      const subject = newSubject();
      const last = await record({ subject, observed_at: ago(10) });
      const res = await post({ subject, observed_at: ago(11) });
      expect(res.status).toBe(409);
      expect(res.body.error).toMatchObject({
        code: 'OBSERVATION_OUT_OF_ORDER',
        meta: {
          last_observation_id: last.id,
          last_observed_at: last.observed_at,
        },
      });
      const same = await record({ subject, observed_at: last.observed_at });
      expect(same.stream_seq).toBe(2);
    });

    test('400 for the future, past what clocks may differ', async () => {
      const subject = newSubject();
      expect(await refusal({ subject, observed_at: ago(-8.5) })).toEqual({
        status: 400,
        code: 'OBSERVATION_FUTURE',
      });
    });

    test('a clock a little ahead measures no later than it arrives', async () => {
      const subject = newSubject();
      const first = await record({ subject, observed_at: ago(-4.9) });
      expect(first.observed_at).toBe(first.recorded_at);
      const next = await record({ subject, observed_at: ago(0) });
      expect(next.stream_seq).toBe(2);
    });

    test('the clock of the database going back refuses no reading in order', async () => {
      const subject = newSubject();
      const { id } = await record({ subject, observed_at: ago(0) });
      const last = ago(-2);
      await db.sequelize.transaction(async (transaction) => {
        await db.sequelize.query(
          `SET LOCAL session_replication_role = replica;
           UPDATE observations SET observed_at = '${last}', recorded_at = '${last}'
            WHERE public_id = '${id}'`,
          { transaction }
        );
      });
      const next = await record({ subject, observed_at: ago(-3) });
      expect(next).toMatchObject({ stream_seq: 2, observed_at: last });
      expect(await refusal({ subject, observed_at: ago(-1) })).toEqual({
        status: 409,
        code: 'OBSERVATION_OUT_OF_ORDER',
      });
    });

    test.each([
      ['a value over 16 KiB', { value: 'é'.repeat(8 * 1024) }],
      ['a list over 256 items', { value: { a: [Array(257).fill(0)] } }],
      ['a value nothing can keep', { value: 'a\u0000b' }],
      ['a property nothing can keep', { value: { '\ud800': 1 } }],
      ['a subject nothing can keep', { subject: 'a\u0000b' }],
      ['a value nested too deep to digest', { value: nested(63) }],
      ['an empty subject', { subject: '' }],
      ['a long subject', { subject: 's'.repeat(513) }],
      ['a name of another form', { name: 'Stock On Hand' }],
      ['a long revision', { revision: 'r'.repeat(256) }],
      ['a long causation', { causation: 'c'.repeat(513) }],
      ['a day that does not exist', { observed_at: '2026-02-30T00:00:00Z' }],
      ['a time with no offset', { observed_at: '2026-02-20T00:00:00' }],
      ['a year 0', { observed_at: '0000-01-01T00:00:00Z' }],
      ['a year of five digits', { valid_until: '9999-12-31T23:59:59-01:00' }],
      ['an empty time', { valid_until: '' }],
      ['a key nothing can keep', { idempotency_key: 'a\u0000b' }],
      ['half a pair in a key', { idempotency_key: 'k\ud800' }],
      ['an observer of its choice', { observer: { id: 'user_x' } }],
      ['a withdrawal with a value', { withdraws: 'obs_x', value: 1 }],
      ['a withdrawal with a revision', { withdraws: 'obs_x', revision: 'r' }],
      ['a withdrawal with a cause', { withdraws: 'obs_x', causation: 'c' }],
      [
        'a withdrawal with an end',
        { withdraws: 'obs_x', valid_until: '2026-02-20T00:00:00Z' },
      ],
    ])('400 for %s', async (_label, body) => {
      expect(await refusal({ subject: newSubject(), ...body })).toEqual({
        status: 400,
        code: 'VALIDATION_FAILED',
      });
    });

    test('the longest texts it accepts fit the indexes', async () => {
      const wide = (length: number) => {
        return Array.from({ length }, (_, index) => {
          return String.fromCodePoint(0x1f300 + ((index * 7919) % 700));
        }).join('');
      };
      const observation = await record(
        {
          subject: wide(256),
          revision: wide(127),
          name: `n${'9'.repeat(127)}`,
        },
        { key: 'k'.repeat(255) }
      );
      expect(observation.stream_seq).toBe(1);
      const cjk = Array.from({ length: 512 }, (_, index) => {
        return String.fromCodePoint(0x4e00 + ((index * 7919) % 20000));
      }).join('');
      await record({ subject: cjk, revision: cjk.slice(0, 255) });
    });

    test('16 KiB, 256 items and 62 levels are accepted', async () => {
      await record({ subject: newSubject(), value: nested(62) });
      await record({
        subject: newSubject(),
        value: 'a'.repeat(16 * 1024 - 2),
      });
      await record({ subject: newSubject(), value: Array(256).fill([]) });
    });

    test('401 without a token, 403 without the permission', async () => {
      const res = await testClient
        .post('/api/v1/observations')
        .send({ project_id: projectId });
      expect(res.status).toBe(401);
      expect(
        await refusal({ subject: newSubject() }, { token: noPermToken })
      ).toEqual({ status: 403, code: 'FORBIDDEN' });
      expect(
        await refusal(
          { subject: newSubject(), project_id: otherProjectId },
          { token: otherUserToken }
        )
      ).toEqual({ status: 403, code: 'FORBIDDEN' });
    });

    test('the event names the observation and carries none of its content', async () => {
      const subject = newSubject();
      const made: Record<string, unknown>[] = [];
      const recorded = await captureEvents({
        type: 'observations.recorded',
        count: 2,
        where: ({ projectPublicId }) => {
          return projectPublicId === projectId;
        },
        action: async () => {
          const reading = await record({
            subject,
            value: 'private',
            causation: 'why',
            revision: 'r9',
          });
          made.push(reading, await record({ subject, withdraws: reading.id }));
        },
        settle: true,
      });
      const told = made.map((observation, index) => {
        return {
          id: observation.id,
          project_id: projectId,
          stream_id: observation.stream_id,
          stream_seq: index + 1,
          withdraws: index === 0 ? null : made[0].id,
          value_commitment: observation.value_commitment,
          observer_commitment: expect.stringMatching(/^sha256s:/),
        };
      });
      expect(
        recorded.map(({ data }) => {
          return data;
        })
      ).toEqual(told);
    });
  });

  describe('the observer', () => {
    const createKey = async (token = userToken) => {
      const res = await authenticatedTestClient(token)
        .post('/api/v1/api-keys')
        .send({ name: `observer-${newSubject()}`, project_id: projectId });
      expect(res.status).toBe(201);
      return res.body as { id: string; key: string };
    };

    test('a key is an agent, and the same observer as its owner', async () => {
      const key = await createKey();
      const subject = newSubject();
      const first = await record({ subject });
      const second = await record({ subject }, { token: key.key });
      expect(second.observer).toEqual({
        type: 'api_key',
        id: key.id,
        kind: 'agent',
        identity: userId,
      });
      expect(second).toMatchObject({
        stream_id: first.stream_id,
        stream_seq: 2,
      });
    });

    test('an OAuth token is an agent', async () => {
      const token = signToken({
        typ: 'oauth',
        claims: {
          publicId: userId,
          role: 'user',
          prj: projectId,
          scope: ACTIONS.join(' '),
        },
        expiresInSeconds: 60,
      });
      const { observer } = await record({ subject: newSubject() }, { token });
      expect(observer).toEqual({
        type: 'user',
        id: userId,
        kind: 'agent',
        identity: userId,
      });
    });

    test('an IAM token is an agent, whomever it says it acts for', async () => {
      const key = await createKey();
      const minted = await authenticatedTestClient(key.key)
        .post('/api/v1/iam/tokens')
        .send({ principal: { type: 'user', id: 'somebody' } });
      expect(minted.status).toBe(201);
      const { observer } = await record(
        { subject: newSubject() },
        { token: minted.body.token }
      );
      expect(observer).toEqual({
        type: 'api_key',
        id: key.id,
        kind: 'agent',
        identity: userId,
      });
    });

    test('work a person started is an agent', async () => {
      const admin = authenticatedTestClient(adminToken);
      const tool = await admin.post('/api/v1/tools').send({
        project_id: projectId,
        name: 'observer-record',
        type: 'builtin',
        actions: ['create-observation'],
      });
      expect(tool.status).toBe(201);
      const subject = newSubject();
      const orchestration = await admin.post('/api/v1/orchestrations').send({
        project_id: projectId,
        name: 'observer-work',
        nodes: [
          {
            id: 'record',
            type: 'tool',
            tool_id: tool.body.id,
            operation_id: 'create-observation',
            input_mapping: {
              project_id: projectId,
              subject,
              name: 'stock.on-hand',
              value: 3,
              observed_at: ago(1),
            },
          },
        ],
        edges: [],
      });
      expect(orchestration.status).toBe(201);
      const run = await admin
        .post('/api/v1/orchestration-runs')
        .send({ orchestration_id: orchestration.body.id, wait: true });
      expect(run.body.status).toBe('completed');
      const recorded = await list({ subject });
      expect(recorded.body.data).toHaveLength(1);
      expect(recorded.body.data[0].observer).toMatchObject({
        type: 'user',
        kind: 'agent',
      });
    });
  });

  describe('Idempotency-Key', () => {
    test('a retry answers what was recorded, and writes nothing', async () => {
      const body = { subject: newSubject(), observed_at: ago(5) };
      const first = await record(body, { key: 'retry-1' });
      await record({ ...body, observed_at: ago(1) });
      const again = await post(body, { key: 'retry-1' });
      expect(again.status).toBe(200);
      expect(again.body).toEqual(first);
      const { body: page } = await list({ subject: body.subject });
      expect(page.data).toHaveLength(2);
    });

    test('concurrent retries record once', async () => {
      const body = { subject: newSubject(), observed_at: ago(5) };
      const answers = await Promise.all(
        Array.from({ length: 12 }, () => {
          return insist(body, { key: 'retry-2' });
        })
      );
      const statuses = answers.map(({ status }) => {
        return status;
      });
      expect(
        statuses.filter((status) => {
          return status === 201;
        })
      ).toHaveLength(1);
      expect(
        statuses.filter((status) => {
          return status === 200;
        })
      ).toHaveLength(11);
    });

    test('a withdrawal is retried as any other', async () => {
      const subject = newSubject();
      const { id, observed_at } = await record({ subject });
      const body = { subject, withdraws: id, observed_at };
      const first = await record(body, { key: 'retry-3' });
      const again = await post(body, { key: 'retry-3' });
      expect(again.status).toBe(200);
      expect(again.body.id).toBe(first.id);
    });

    test('409 for another request, in the same stream or not', async () => {
      const body = { subject: newSubject(), observed_at: ago(5) };
      await record(body, { key: 'retry-4' });
      const reused = { status: 409, code: 'IDEMPOTENCY_KEY_REUSED' };
      expect(await refusal({ ...body, value: 2 }, { key: 'retry-4' })).toEqual(
        reused
      );
      expect(
        await refusal({ ...body, subject: newSubject() }, { key: 'retry-4' })
      ).toEqual(reused);
    });

    test('two streams racing for one key record one', async () => {
      const outcomes = await Promise.all(
        Array.from({ length: 8 }, () => {
          return insist({ subject: newSubject() }, { key: 'retry-5' });
        })
      );
      const recorded = outcomes.filter(({ status }) => {
        return status === 201;
      });
      const reused = outcomes.filter(({ body }) => {
        return body.error?.code === 'IDEMPOTENCY_KEY_REUSED';
      });
      expect([recorded.length, reused.length]).toEqual([1, 7]);
    });

    test('409 when the stream is busy once the key was taken in another', async () => {
      const subject = newSubject();
      const { stream_id } = await record({ subject });
      const stream = await db.ObservationStream.findOne({
        where: { publicId: stream_id },
        rejectOnEmpty: true,
      });
      const { observerIdentity, name } = stream;
      const key = 'retry-8';
      const ofStream = canonicalJson([
        stream.projectId,
        observerIdentity,
        subject,
        name,
      ]);
      const holder = await db.sequelize.transaction();
      const create = db.Observation.create.bind(db.Observation);
      let held: Promise<unknown> = Promise.resolve();
      const taken = jest
        .spyOn(db.Observation, 'create')
        .mockImplementationOnce(async (...args: unknown[]) => {
          await record({ subject: newSubject() }, { key });
          held = lockForTransaction({
            sequelize: db.sequelize,
            transaction: holder,
            namespace: 'observationStream',
            id: createHash('sha256').update(ofStream).digest().readInt32BE(0),
          });
          await pollFor({
            read: async () => {
              const [rows] = await db.sequelize.query(
                'SELECT 1 FROM pg_locks WHERE NOT granted'
              );
              return rows.length;
            },
            pick: (waiting) => {
              return waiting > 0 || undefined;
            },
          });
          return create(...(args as Parameters<typeof create>));
        });
      const outcome = await refusal({ subject }, { key });
      taken.mockRestore();
      await held;
      await holder.rollback();
      expect(outcome).toEqual({ status: 409, code: 'OBSERVATION_BUSY' });
    });

    test('409 through another credential of the observer', async () => {
      const key = await authenticatedTestClient(userToken)
        .post('/api/v1/api-keys')
        .send({ name: 'observer-retry', project_id: projectId });
      const body = { subject: newSubject(), observed_at: ago(5) };
      await record(body, { key: 'retry-7', token: key.body.key });
      expect(await refusal(body, { key: 'retry-7' })).toEqual({
        status: 409,
        code: 'IDEMPOTENCY_KEY_REUSED',
      });
    });

    test('a key belongs to its observer', async () => {
      const body = { subject: newSubject(), observed_at: ago(5) };
      await record(body, { key: 'retry-6' });
      await record(
        { ...body, value: 2 },
        { key: 'retry-6', token: otherUserToken }
      );
    });
  });

  describe('a withdrawal', () => {
    test('takes back the last reading, and moves the stream', async () => {
      const subject = newSubject();
      const reading = await record({ subject, value: 4 });
      const { observed_at } = reading;
      const withdrawal = await record({
        subject,
        withdraws: reading.id,
        observed_at,
      });
      expect(withdrawal).toMatchObject({
        withdraws: reading.id,
        value: null,
        stream_seq: 2,
      });
      const { body } = await authenticatedTestClient(userToken).get(
        `/api/v1/observations/${reading.id}`
      );
      expect(body).toEqual({ ...reading, withdrawn_by: withdrawal.id });
      const corrected = await record({ subject, value: 5, observed_at });
      expect(corrected.stream_seq).toBe(3);
    });

    test('409 unless it names the last reading of the stream', async () => {
      const subject = newSubject();
      const first = await record({ subject, observed_at: ago(9) });
      const last = await record({ subject, observed_at: ago(8) });
      const invalid = { status: 409, code: 'OBSERVATION_WITHDRAW_INVALID' };
      expect(await refusal({ subject, withdraws: first.id })).toEqual(invalid);
      expect(await refusal({ subject, withdraws: 'obs_none' })).toEqual(
        invalid
      );
      expect(
        await refusal({ subject: newSubject(), withdraws: last.id })
      ).toEqual(invalid);
      const withdrawal = await record({ subject, withdraws: last.id });
      expect(await refusal({ subject, withdraws: last.id })).toEqual(invalid);
      expect(await refusal({ subject, withdraws: withdrawal.id })).toEqual(
        invalid
      );
    });

    test('orders nothing: only a reading that stands does', async () => {
      const subject = newSubject();
      const first = await record({ subject, observed_at: ago(90) });
      const wrong = await record({ subject, observed_at: ago(10) });
      const early = await post({
        subject,
        withdraws: wrong.id,
        observed_at: ago(11),
      });
      expect(early.body.error).toMatchObject({
        code: 'OBSERVATION_OUT_OF_ORDER',
        meta: { last_observation_id: wrong.id },
      });
      await record({ subject, withdraws: wrong.id });

      const before = await post({ subject, observed_at: ago(91) });
      expect(before.body.error).toMatchObject({
        code: 'OBSERVATION_OUT_OF_ORDER',
        meta: { last_observation_id: first.id },
      });
      const corrected = await record({ subject, observed_at: ago(60) });
      expect(corrected.stream_seq).toBe(4);
    });

    test('takes back one reading after another, the last that stands first', async () => {
      const subject = newSubject();
      const first = await record({ subject, observed_at: ago(30) });
      const second = await record({ subject, observed_at: first.observed_at });
      await record({ subject, withdraws: second.id });
      await record({ subject, withdraws: first.id });
      expect(await refusal({ subject, withdraws: first.id })).toEqual({
        status: 409,
        code: 'OBSERVATION_WITHDRAW_INVALID',
      });
      const { stream_seq } = await record({ subject, observed_at: ago(40) });
      expect(stream_seq).toBe(5);
    });

    test('403 for the reading of another observer', async () => {
      const subject = newSubject();
      const theirs = await record({ subject }, { token: otherUserToken });
      expect(await refusal({ subject, withdraws: theirs.id })).toEqual({
        status: 403,
        code: 'OBSERVATION_WITHDRAW_FORBIDDEN',
      });
    });
  });

  describe('GET /api/v1/observations', () => {
    test('lists the last recorded first, a page at a time', async () => {
      const subject = newSubject();
      const ids: string[] = [];
      for (const value of [1, 2, 3]) {
        ids.unshift((await record({ subject, value })).id);
      }
      const first = await list({ subject, limit: 2 });
      const second = await list({
        subject,
        limit: 2,
        cursor: first.body.next_cursor,
      });
      const listed = [...first.body.data, ...second.body.data].map(({ id }) => {
        return id;
      });
      expect(listed).toEqual(ids);
      expect(second.body.next_cursor).toBeNull();
    });

    test('every filter narrows it', async () => {
      const subject = newSubject();
      const old = await record({ subject, revision: 'r1' });
      const named = await record({ subject, name: 'stock.reserved' });
      const theirs = await record({ subject }, { token: otherUserToken });
      const idsOf = async (query: Record<string, unknown>) => {
        const res = await list({ subject, ...query });
        expect(res.status).toBe(200);
        return res.body.data.map(({ id }: { id: string }) => {
          return id;
        });
      };
      expect(await idsOf({})).toEqual([theirs.id, named.id, old.id]);
      expect(await idsOf({ revision: 'r1' })).toEqual([old.id]);
      expect(await idsOf({ name: 'stock.reserved' })).toEqual([named.id]);
      expect(await idsOf({ observer: theirs.observer.identity })).toEqual([
        theirs.id,
      ]);
      expect(await idsOf({ from: theirs.recorded_at })).toEqual([theirs.id]);
      expect(await idsOf({ to: old.recorded_at })).toEqual([old.id]);
    });

    test.each([
      'yesterday',
      '1',
      '2026-02-30',
      '2026-02-30T00:00:00Z',
      '2026-03-0005:22:44Z',
      '0000-01-01T00:00:00Z',
      '-000001-01-01T00:00:00Z',
      '0001-01-01T00:00:00+01:00',
      '9999-12-31T23:59:59-01:00',
    ])('400 for %s, a bound that is no time', async (from) => {
      const res = await list({ from });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test.each([
      '2024-02-29',
      '0001-01-01T00:00:00Z',
      '2026-01-01T00:30:00+01:00',
      '9999-12-31T23:59:59.999Z',
    ])('200 for %s, a bound that is a time', async (from) => {
      expect((await list({ from })).status).toBe(200);
    });

    test('401 without a token, 403 for a project out of reach', async () => {
      expect((await testClient.get('/api/v1/observations')).status).toBe(401);
      expect((await list({}, noPermToken)).status).toBe(403);
    });
  });

  describe('GET /api/v1/observations/{observation_id}', () => {
    test('404 for none, and for one the caller may not read', async () => {
      const { id } = await record({
        subject: newSubject(),
        project_id: otherProjectId,
      });
      const get = (observationId: string, token: string) => {
        return authenticatedTestClient(token).get(
          `/api/v1/observations/${observationId}`
        );
      };
      expect((await get(id, userToken)).status).toBe(200);
      const hidden = await get(id, otherUserToken);
      const missing = await get('obs_none', otherUserToken);
      expect([hidden.status, missing.status]).toEqual([404, 404]);
      expect(hidden.body.error.code).toBe(missing.body.error.code);
      const anonymous = await testClient.get(`/api/v1/observations/${id}`);
      expect(anonymous.status).toBe(401);
    });
  });
});
