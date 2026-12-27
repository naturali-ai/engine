import crypto from 'node:crypto';

import { db } from 'src/db';

import {
  type AgentToolTurn,
  startAgentToolTurn,
} from '../../fixtures/agentToolTurn';
import { createScopedPrincipal } from '../../fixtures/bootstrap';
import { captureEvents } from '../../fixtures/eventCapture';
import { startSecondServerProcess } from '../../fixtures/secondServerProcess';
import { authenticatedTestClient, testClient } from '../../testClient';

/** One key opens at most one session, whoever and whichever process sends it. */

const AUDIENCE = 'https://api.example.com';
const ON_BEHALF_OF = 'X-Naturali-Engine-On-Behalf-Of';
const ENV = ['TOOL_ASSERTION_PRIVATE_KEY', 'ACTOR_TOKEN_AUDIENCE'] as const;
const savedEnv = ENV.map((name) => {
  return [name, process.env[name]] as const;
});

describe('Session create idempotency', () => {
  let turn: AgentToolTurn;
  let agentId: string;
  let singleSessionAgentId: string;
  let projectKey: string;
  let seq = 0;

  const unique = (prefix: string) => {
    seq += 1;
    return `${prefix}-${seq}`;
  };

  type Create = {
    key?: string;
    token?: string;
    assertion?: string;
    body?: Record<string, unknown>;
  };

  const create = (args: Create) => {
    const request = authenticatedTestClient(args.token ?? turn.adminToken).post(
      '/api/v1/sessions'
    );
    if (args.key) request.set('Idempotency-Key', args.key);
    if (args.assertion) request.set(ON_BEHALF_OF, args.assertion);
    return request.send({ agent_id: agentId, ...args.body });
  };

  const post = async (path: string, body: object, token = turn.adminToken) => {
    const res = await authenticatedTestClient(token)
      .post(`/api/v1${path}`)
      .send(body);
    expect({ status: res.status, error: res.body.error }).toEqual({
      status: 201,
    });
    return res.body;
  };

  const createActor = async (): Promise<string> => {
    const { id } = await post('/actors', {
      project_id: turn.projectId,
      name: unique('actor'),
    });
    return id;
  };

  const countNamed = (name: string) => {
    return db.Session.count({ where: { name } });
  };

  const tokenActingFor = async (id: string): Promise<string> => {
    const { token } = await post(
      '/iam/tokens',
      {
        policy: { statement: [{ effect: 'Allow', action: ['*'] }] },
        principal: { type: 'customer', id },
      },
      projectKey
    );
    return token;
  };

  /** Two different people's creates under one key: a session for each. */
  const expectOneEach = async (one: Create, other: Create) => {
    const key = unique('k-each');
    const first = await create({ key, ...one });
    const second = await create({ key, ...other });
    expect([first.status, second.status]).toEqual([201, 201]);
    expect(second.body.id).not.toBe(first.body.id);
    for (const [sent, answered] of [
      [one, first],
      [other, second],
    ] as const) {
      const again = await create({ key, ...sent });
      expect([again.status, again.body.id]).toEqual([200, answered.body.id]);
    }
  };

  beforeAll(async () => {
    process.env.TOOL_ASSERTION_PRIVATE_KEY = crypto
      .generateKeyPairSync('ed25519')
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    process.env.ACTOR_TOKEN_AUDIENCE = AUDIENCE;
    turn = await startAgentToolTurn({ prefix: 'sesscreateidem' });
    agentId = await turn.createAgent({});
    singleSessionAgentId = await turn.createAgent({
      single_session_per_actor: true,
    });
    ({ key: projectKey } = await post('/api-keys', {
      name: 'project key',
      project_id: turn.projectId,
    }));
  });

  afterAll(async () => {
    for (const [name, value] of savedEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await turn.close();
  });

  describe('POST /api/v1/sessions', () => {
    test('the same create twice opens one session and announces it once', async () => {
      const name = unique('once');
      const body = { name, auto_generate: true, tags: { b: '2', a: '1' } };
      const answers: Array<{ status: number; id: string }> = [];
      const events = await captureEvents({
        type: 'sessions.created',
        where: ({ data }) => {
          return data.name === name;
        },
        action: async () => {
          for (const tags of [body.tags, { a: '1', b: '2' }]) {
            const res = await create({ key: name, body: { ...body, tags } });
            answers.push({ status: res.status, id: res.body.id });
          }
        },
        settle: true,
      });
      const [{ id }] = answers;
      expect(answers).toEqual([
        { status: 201, id },
        { status: 200, id },
      ]);
      expect(await countNamed(name)).toBe(1);
      expect(events).toHaveLength(1);
    });

    test('the body field and the header are one key, and two are refused', async () => {
      const key = unique('k-both');
      const first = await create({ body: { idempotency_key: key } });
      const again = await create({ key });
      expect([first.status, again.status]).toEqual([201, 200]);
      expect(again.body.id).toBe(first.body.id);

      const refused = await create({ key, body: { idempotency_key: 'other' } });
      expect(refused.status).toBe(400);
      expect(refused.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('concurrent creates under one key open one session', async () => {
      const name = unique('race');
      const responses = await Promise.all(
        Array.from({ length: 5 }, () => {
          return create({ key: name, body: { name } });
        })
      );
      expect(
        responses
          .map(({ status }) => {
            return status;
          })
          .sort()
      ).toEqual([200, 200, 200, 200, 201]);
      expect(
        new Set(
          responses.map(({ body }) => {
            return body.id;
          })
        ).size
      ).toBe(1);
      expect(await countNamed(name)).toBe(1);
      expect(await db.Conversation.count({ where: { name } })).toBe(1);
    });

    test('concurrent creates in two server processes open one session', async () => {
      const second = await startSecondServerProcess();
      try {
        const names = [unique('process'), unique('process'), unique('process')];
        for (const name of names) {
          const [here, there] = await Promise.all([
            create({ key: name, body: { name } }),
            fetch(`${second.baseUrl}/api/v1/sessions`, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${turn.adminToken}`,
                'Content-Type': 'application/json',
                'Idempotency-Key': name,
              },
              body: JSON.stringify({ agent_id: agentId, name }),
            }),
          ]);
          const answered = (await there.json()) as { id: string };
          expect([here.status, there.status].sort()).toEqual([200, 201]);
          expect(answered.id).toBe(here.body.id);
          expect(await countNamed(name)).toBe(1);
        }
      } finally {
        await second.close();
      }
    });

    test('concurrent creates meet no conflict with their own session', async () => {
      const body = {
        agent_id: singleSessionAgentId,
        actor_id: await createActor(),
      };
      const key = unique('k-single');
      const responses = await Promise.all(
        Array.from({ length: 4 }, () => {
          return create({ key, body });
        })
      );
      expect(
        responses
          .map(({ status }) => {
            return status;
          })
          .sort()
      ).toEqual([200, 200, 200, 201]);
      expect(
        new Set(
          responses.map((response) => {
            return response.body.id;
          })
        ).size
      ).toBe(1);

      const other = await create({ key: unique('k-single'), body });
      expect(other.status).toBe(409);
      expect(other.body.error.code).toBe('SINGLE_SESSION_CONFLICT');
    });

    test('another key, or none, opens another session', async () => {
      const name = unique('another');
      const responses = [
        await create({ key: unique('k'), body: { name } }),
        await create({ key: unique('k'), body: { name } }),
        await create({ body: { name } }),
        await create({ body: { name } }),
      ];
      expect(
        responses.map(({ status }) => {
          return status;
        })
      ).toEqual([201, 201, 201, 201]);
      expect(await countNamed(name)).toBe(4);
    });

    test('a key reused with different parameters is 409', async () => {
      const key = unique('k-reuse');
      const body = { name: key, tool_context: { token: 'one' } };
      await create({ key, body });
      for (const change of [
        { name: 'changed' },
        { agent_id: singleSessionAgentId },
        { actor_id: await createActor() },
        { tags: { a: '1' } },
        { auto_generate: true },
        { tool_context: { token: 'two' } },
        { inactivity_ttl_seconds: 60 },
        { message_delay_seconds: 1 },
        { max_context_messages: 5 },
      ]) {
        const reused = await create({ key, body: { ...body, ...change } });
        expect([change, reused.status, reused.body.error?.code]).toEqual([
          change,
          409,
          'IDEMPOTENCY_KEY_REUSED',
        ]);
      }
      expect(await countNamed(key)).toBe(1);
    });

    test('a field sent at its default is the field left out', async () => {
      const key = unique('k-default');
      const first = await create({ key });
      const again = await create({
        key,
        body: {
          tags: {},
          auto_generate: false,
          tool_context: null,
          inactivity_ttl_seconds: 0,
          message_delay_seconds: null,
          max_context_messages: null,
        },
      });
      expect([again.status, again.body.id]).toEqual([200, first.body.id]);
    });

    test('a repeat answers a closed session as it is', async () => {
      const key = unique('k-closed');
      const { body: session } = await create({ key });
      await authenticatedTestClient(turn.adminToken)
        .patch(`/api/v1/sessions/${session.id}`)
        .send({ status: 'closed' });
      const again = await create({ key });
      expect(again.status).toBe(200);
      expect(again.body).toMatchObject({ id: session.id, status: 'closed' });
    });

    test('a deleted session releases its key', async () => {
      const key = unique('k-deleted');
      const { body: session } = await create({ key });
      await authenticatedTestClient(turn.adminToken).delete(
        `/api/v1/sessions/${session.id}`
      );
      const again = await create({ key });
      expect(again.status).toBe(201);
      expect(again.body.id).not.toBe(session.id);
    });

    test('a failed create claims no key', async () => {
      const key = unique('k-failed');
      const failed = await create({
        key,
        body: { actor_id: 'actor_V1StGXR8Z5jdHi6B' },
      });
      expect(failed.body.error.code).toBe('ACTOR_NOT_FOUND');
      expect((await create({ key })).status).toBe(201);
    });

    test('a caller without agents:CreateSession is 403, one without a token 401', async () => {
      const key = unique('k-denied');
      await create({ key });
      const token = await createScopedPrincipal({
        adminToken: turn.adminToken,
        projectId: turn.projectId,
        username: unique('sesscreateidemuser'),
        actions: ['agents:GetAgent'],
      });
      expect((await create({ key, token })).status).toBe(403);
      const anonymous = await testClient
        .post('/api/v1/sessions')
        .set('Idempotency-Key', key)
        .send({ agent_id: agentId });
      expect(anonymous.status).toBe(401);
    });
  });

  describe('one key sent by two callers', () => {
    test('two users open a session each', async () => {
      const token = await createScopedPrincipal({
        adminToken: turn.adminToken,
        projectId: turn.projectId,
        username: unique('sesscreateidemuser'),
        actions: ['agents:CreateSession'],
      });
      await expectOneEach({}, { token });
    });

    test('two actor access tokens open a session each', async () => {
      const { id: policyId } = await post('/policies', {
        document: {
          statement: [{ effect: 'Allow', action: ['agents:CreateSession'] }],
        },
      });
      const asActor = async (): Promise<Create> => {
        const actorId = await createActor();
        const { access_token: token } = await post('/actor-tokens', {
          actor_id: actorId,
          audience: AUDIENCE,
          policy_ids: [policyId],
        });
        return { token, body: { actor_id: actorId } };
      };
      await expectOneEach(await asActor(), await asActor());
    });

    test('two people one project key acts for open a session each', async () => {
      await expectOneEach(
        { token: await tokenActingFor('ana') },
        { token: await tokenActingFor('bia') }
      );
      await expectOneEach(
        { token: projectKey },
        { token: await tokenActingFor('ana') }
      );
    });

    test('two people a tool server calls back for open a session each', async () => {
      const path = `/${turn.unique('mcp')}`;
      turn.target.reply(path, (body) => {
        const result =
          body.method === 'tools/list'
            ? { tools: [{ name: 'echo' }] }
            : { content: [{ type: 'text', text: '{"ok":true}' }] };
        return { body: { jsonrpc: '2.0', id: body.id, result } };
      });
      const tool = await turn.createTool({
        type: 'mcp',
        execute: undefined,
        parameters: undefined,
        mcp: { url: `${turn.target.baseUrl}${path}` },
      });
      const callbackFor = async (id: string): Promise<Create> => {
        const called = await authenticatedTestClient(await tokenActingFor(id))
          .post(`/api/v1/tools/${tool.id}/call`)
          .send({ action: 'echo', input: {} });
        expect(called.status).toBe(200);
        const calls = turn.target.requestsAt(path).filter((request) => {
          return request.body.method === 'tools/call';
        });
        const assertion = calls.at(-1)?.headers[
          'x-naturali-engine-tool-assertion'
        ] as string;
        return { token: projectKey, assertion };
      };
      await expectOneEach(await callbackFor('ana'), await callbackFor('bia'));
    });

    test('a key one caller sends for another actor is 409', async () => {
      const key = unique('k-actors');
      await create({ key, body: { actor_id: await createActor() } });
      const reused = await create({
        key,
        body: { actor_id: await createActor() },
      });
      expect(reused.status).toBe(409);
      expect(reused.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    });
  });
});
