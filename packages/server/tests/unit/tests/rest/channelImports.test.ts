import createDebug from 'debug';
import { db } from 'src/db';
import { decryptStoredSecret } from 'src/lib/secrets';

import {
  connectFixtureKinds,
  setupChannelProject,
} from '../../fixtures/channels/connectedKinds';
import { secretSentinel } from '../../fixtures/secretSentinel';
import { authenticatedTestClient, testClient } from '../../testClient';

const IMPORTS = '/api/v1/channel-imports';
const SECRET = secretSentinel({ label: 'imported' });

type Body = Record<string, unknown>;

describe('PUT /channel-imports/{channel_id}', () => {
  let kinds: ReturnType<typeof connectFixtureKinds>;
  let project: Awaited<ReturnType<typeof setupChannelProject>>;
  let agentId: string;
  let sequence = 0;

  const next = (prefix: string): string => {
    sequence += 1;
    return `${prefix}Imported${sequence}`;
  };

  const importOf = (body: Body = {}): Body => {
    sequence += 1;
    return {
      project_id: project.projectId,
      kind: 'telegram',
      connection: {
        routing_key: String(9000 + sequence),
        transport: 'webhook',
        config: { username: 'imported_bot', joins_groups: true },
        credentials: { bot_token: SECRET },
      },
      default: { action: 'agent', agent_id: agentId },
      ...body,
    };
  };

  const send = (args: { id: string; body: Body }) => {
    return project.admin.put(`${IMPORTS}/${args.id}`).send(args.body);
  };

  const createActor = () => {
    return project.post('/api/v1/actors', {
      project_id: project.projectId,
      name: next('person'),
    });
  };

  const createSession = (args: { actorId: string; agentId?: string }) => {
    return project.post('/api/v1/sessions', {
      agent_id: args.agentId ?? agentId,
      actor_id: args.actorId,
    });
  };

  /** One person's address with the session they are in the middle of. */
  const openDm = async (args: { bound: boolean }) => {
    const actorId = await createActor();
    const sessionId = await createSession({ actorId });
    const address = {
      id: next('addr_'),
      identifier: `telegram:dm:${70000 + sequence}`,
      display_name: 'Ana',
      actor_id: actorId,
      actor_bound: args.bound,
    };
    const conversation = {
      address_id: address.id,
      agent_id: agentId,
      session_id: sessionId,
      actor_id: null,
    };
    return { actorId, sessionId, address, conversation };
  };

  const conversationsOf = async (channelId: string) => {
    const rows = await db.ChannelConversation.findAll({
      include: [
        { model: db.Channel, as: 'channel', where: { publicId: channelId } },
        { model: db.Address, as: 'address' },
        { model: db.Session, as: 'session' },
        { model: db.Actor, as: 'actor' },
      ],
      order: [['id', 'ASC']],
    });
    return rows.map((row) => {
      return {
        address: row.address.publicId,
        thread: row.thread,
        agent: row.agentPublicId,
        session: row.session?.publicId ?? null,
        actor: row.actor?.publicId ?? null,
        state: row.state,
      };
    });
  };

  const routesOf = async (channelId: string): Promise<Body[]> => {
    const res = await project.admin.get(
      `/api/v1/channel-routes?channel_id=${channelId}`
    );
    return res.body.data;
  };

  const refusal = async (body: Body, id = next('chan_')) => {
    const res = await send({ id, body });
    const read = await project.admin.get(`/api/v1/channels/${id}`);
    return { status: res.status, error: res.body.error, stored: read.status };
  };

  beforeAll(async () => {
    kinds = connectFixtureKinds();
    project = await setupChannelProject({
      prefix: 'channelimports',
      policyActions: ['channel-imports:ImportChannel'],
    });
    agentId = await project.createActingAgent();
  });

  beforeEach(() => {
    kinds.requests.length = 0;
  });

  afterAll(() => {
    kinds.disconnect();
  });

  test('keeps the channel id, writes it inactive and calls no provider', async () => {
    const id = next('chan_');
    const generations = await db.Generation.count();
    const body = importOf({ max_context_messages: 20 });
    const res = await send({ id, body });
    const read = await project.admin.get(`/api/v1/channels/${id}`);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      channel_routes: 0,
      addresses: 0,
      conversations: 0,
    });
    expect(read.status).toBe(200);
    expect(read.body).toEqual(res.body.channel);
    expect(read.body).toMatchObject({
      id,
      project_id: project.projectId,
      kind: 'telegram',
      active: false,
      has_credential: true,
      default: { action: 'agent', agent_id: agentId },
      max_context_messages: 20,
    });
    expect(kinds.requests).toEqual([]);
    expect(await db.Generation.count()).toBe(generations);
  });

  test('is enabled apart, under the same id', async () => {
    const id = next('chan_');
    await send({ id, body: importOf() });
    const res = await project.admin
      .patch(`/api/v1/channels/${id}`)
      .send({ active: true });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id, active: true });
    expect(kinds.requests).toEqual([]);
  });

  test.each([true, false])(
    'keeps the address id and an actor whose binding is %s',
    async (bound) => {
      const { actorId, address, conversation, sessionId } = await openDm({
        bound,
      });
      const id = next('chan_');
      const res = await send({
        id,
        body: importOf({ addresses: [address], conversations: [conversation] }),
      });
      const read = await project.admin.get(`/api/v1/addresses/${address.id}`);
      const row = await db.Address.findOne({ where: { publicId: address.id } });

      expect(res.status).toBe(200);
      expect(read.body).toMatchObject({
        id: address.id,
        identifier: address.identifier,
        display_name: 'Ana',
        actor_id: actorId,
        action: null,
      });
      expect(row?.actorBound).toBe(bound);
      expect(await conversationsOf(id)).toEqual([
        {
          address: address.id,
          thread: '',
          agent: agentId,
          session: sessionId,
          actor: null,
          state: {},
        },
      ]);
      const session = await db.Session.findOne({
        where: { publicId: sessionId },
      });
      expect(session?.systemTags).toMatchObject({
        channel: id,
        address: address.id,
      });
    }
  );

  test('keeps the session and actor of each thread of one shared place', async () => {
    const id = next('chan_');
    const address = {
      id: next('addr_'),
      identifier: `telegram:group:-${sequence}`,
      actor_id: null,
      actor_bound: false,
    };
    const threads = ['11', '12'];
    const conversations = await Promise.all(
      threads.map(async (thread) => {
        const actorId = await createActor();
        return {
          address_id: address.id,
          thread,
          agent_id: agentId,
          session_id: await createSession({ actorId }),
          actor_id: actorId,
          state: { opened_by: thread },
        };
      })
    );
    const res = await send({
      id,
      body: importOf({ addresses: [address], conversations }),
    });

    expect(res.status).toBe(200);
    expect(await conversationsOf(id)).toEqual(
      conversations.map((conversation) => {
        return {
          address: address.id,
          thread: conversation.thread,
          agent: agentId,
          session: conversation.session_id,
          actor: conversation.actor_id,
          state: conversation.state,
        };
      })
    );
  });

  test('sent again it leaves the same channel, routes and conversations', async () => {
    const id = next('chan_');
    const { address, conversation } = await openDm({ bound: true });
    const body = importOf({
      routes: [
        { surface: 'dm', action: 'agent', agent_id: agentId, priority: 2 },
        { surface: 'group', action: 'silence', active: false },
      ],
      addresses: [address],
      conversations: [conversation],
    });
    const first = await send({ id, body });
    const before = {
      routes: (await routesOf(id)).map((route) => {
        return [route.id, route.surface, route.action, route.active];
      }),
      conversations: await conversationsOf(id),
    };
    const second = await send({ id, body });
    const after = {
      routes: (await routesOf(id)).map((route) => {
        return [route.id, route.surface, route.action, route.active];
      }),
      conversations: await conversationsOf(id),
    };

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(before.routes).toHaveLength(2);
    expect(after).toEqual(before);
    expect(await db.Channel.count({ where: { publicId: id } })).toBe(1);
  });

  test('a corrected import replaces what the first one wrote', async () => {
    const id = next('chan_');
    const { address, conversation } = await openDm({ bound: true });
    const body = importOf({
      routes: [{ surface: 'dm', action: 'silence' }],
      addresses: [address],
      conversations: [conversation],
    });
    await send({ id, body });
    const res = await send({
      id,
      body: { ...body, routes: [], conversations: [] },
    });

    expect(res.status).toBe(200);
    expect(await routesOf(id)).toEqual([]);
    expect(await conversationsOf(id)).toEqual([]);
  });

  test('refuses a channel that is enabled, leaving its conversations', async () => {
    const id = next('chan_');
    const { address, conversation } = await openDm({ bound: true });
    const body = importOf({
      addresses: [address],
      conversations: [conversation],
    });
    await send({ id, body });
    await project.admin.patch(`/api/v1/channels/${id}`).send({ active: true });
    const res = await send({ id, body: { ...body, conversations: [] } });

    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: 'CHANNEL_IMPORT_CONFLICT',
      meta: { channel_id: id },
    });
    expect(await conversationsOf(id)).toHaveLength(1);
  });

  test('refuses a disabled channel that has received a message', async () => {
    const id = next('chan_');
    const { address } = await openDm({ bound: true });
    const body = importOf({ addresses: [address] });
    await send({ id, body });
    const channel = await db.Channel.findOne({
      where: { publicId: id },
      rejectOnEmpty: true,
    });
    await db.ChannelInbound.create({
      channelId: channel.id,
      dedupeKey: id,
      raw: { text: 'hello' },
      status: 'completed',
    });
    const res = await send({ id, body });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CHANNEL_IMPORT_CONFLICT');
  });

  describe('credentials', () => {
    let lines: string[];
    let namespaces: string;
    const logs = process.env.NATURALI_ENGINE_ERROR_LOGS_ENABLED;

    beforeEach(() => {
      delete process.env.NATURALI_ENGINE_ERROR_LOGS_ENABLED;
      lines = [];
      const capture = (...parts: unknown[]) => {
        lines.push(
          parts
            .map((part) => {
              return typeof part === 'string' ? part : JSON.stringify(part);
            })
            .join(' ')
        );
      };
      for (const method of ['error', 'warn', 'log', 'info'] as const) {
        jest.spyOn(console, method).mockImplementation(capture);
      }
      namespaces = createDebug.disable();
      createDebug.enable('naturali-engine:*');
      jest.spyOn(createDebug, 'log').mockImplementation(capture);
    });

    afterEach(() => {
      jest.restoreAllMocks();
      createDebug.disable();
      createDebug.enable(namespaces);
      if (logs === undefined) {
        delete process.env.NATURALI_ENGINE_ERROR_LOGS_ENABLED;
      } else {
        process.env.NATURALI_ENGINE_ERROR_LOGS_ENABLED = logs;
      }
    });

    test('are stored encrypted, and in no response, log or audit entry', async () => {
      const id = next('chan_');
      const res = await send({ id, body: importOf() });
      const read = await project.admin.get(`/api/v1/channels/${id}`);
      const row = await db.Channel.findOne({
        where: { publicId: id },
        rejectOnEmpty: true,
      });
      const audited = await db.AuditEntry.findAll();

      expect(res.status).toBe(200);
      expect(JSON.stringify(row.toJSON())).not.toContain(SECRET);
      expect(
        JSON.parse(
          decryptStoredSecret({
            stored: row.encryptedCredentials ?? '',
            label: 'test',
          })
        )
      ).toEqual({ bot_token: SECRET });
      for (const shown of [res.body, read.body, audited]) {
        expect(JSON.stringify(shown)).not.toContain(SECRET);
      }
      expect(lines.join('\n')).toContain(id);
      expect(lines.join('\n')).not.toContain(SECRET);
    });

    test.each([
      [
        'an unknown agent',
        { default: { action: 'agent', agent_id: 'agent_x' } },
      ],
      ['a field the body does not have', { bot_token: SECRET }],
      ['credentials that are not an object', { connection: SECRET }],
      ['a kind not connected here', { kind: 'pigeon' }],
    ])('are not quoted when refused for %s', async (_, body) => {
      const res = await send({ id: next('chan_'), body: importOf(body) });

      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).not.toContain(SECRET);
      expect(lines.join('\n')).not.toContain(SECRET);
    });

    test('are not quoted when the account is taken', async () => {
      const body = importOf();
      await send({ id: next('chan_'), body });
      const res = await send({ id: next('chan_'), body });

      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('CHANNEL_ALREADY_CONNECTED');
      expect(JSON.stringify(res.body)).not.toContain(SECRET);
      expect(lines.join('\n')).not.toContain(SECRET);
    });

    test('are not quoted from a body that does not parse', async () => {
      const res = await project.admin
        .put(`${IMPORTS}/${next('chan_')}`)
        .set('Content-Type', 'application/json')
        .send(`{"a": *secret*}`);

      expect(res.status).toBe(400);
      expect(res.body.error.message).toContain('Malformed request body');
      expect(JSON.stringify(res.body)).not.toContain('*secret*');
      expect(lines.join('\n')).toContain('Request failed');
      expect(lines.join('\n')).not.toContain('*secret*');
    });
  });

  describe('what it refuses, storing nothing', () => {
    test.each([
      ['session_id', 'sess_missing', 'SESSION_NOT_FOUND'],
      ['agent_id', 'agent_missing', 'AGENT_NOT_FOUND'],
      ['actor_id', 'actor_missing', 'ACTOR_NOT_FOUND'],
    ])(
      "a conversation's unknown %s, naming it",
      async (field, missing, code) => {
        const { address, conversation } = await openDm({ bound: false });
        const { error, status, stored } = await refusal(
          importOf({
            addresses: [address],
            conversations: [{ ...conversation, [field]: missing }],
          })
        );

        expect(status).toBe(400);
        expect(error.code).toBe(code);
        expect(error.message).toContain(missing);
        expect(stored).toBe(404);
      }
    );

    test("another project's session", async () => {
      const { address, conversation, sessionId } = await openDm({
        bound: false,
      });
      const { error, status } = await refusal(
        importOf({
          project_id: project.otherProjectId,
          default: { action: 'silence' },
          addresses: [{ ...address, actor_id: null }],
          conversations: [conversation],
        })
      );

      expect(status).toBe(400);
      expect(error).toMatchObject({ code: 'SESSION_NOT_FOUND' });
      expect(error.message).toContain(sessionId);
    });

    test('a session of another agent, or of another actor', async () => {
      const otherAgent = await project.createActingAgent();
      const { address, conversation } = await openDm({ bound: false });
      const agent = await refusal(
        importOf({
          addresses: [address],
          conversations: [{ ...conversation, agent_id: otherAgent }],
        })
      );
      const actor = await refusal(
        importOf({
          addresses: [{ ...address, actor_id: await createActor() }],
          conversations: [conversation],
        })
      );

      expect(agent).toMatchObject({
        status: 400,
        error: { meta: { field: 'agent_id' } },
        stored: 404,
      });
      expect(actor).toMatchObject({
        status: 400,
        error: { meta: { field: 'session_id' } },
        stored: 404,
      });
    });

    test('an actor of its own for one person, or none for a shared place', async () => {
      const { actorId, address, conversation } = await openDm({ bound: false });
      const own = await refusal(
        importOf({
          addresses: [address],
          conversations: [{ ...conversation, actor_id: actorId }],
        })
      );
      const shared = await refusal(
        importOf({
          addresses: [
            { ...address, identifier: `telegram:group:-${sequence}` },
          ],
          conversations: [conversation],
        })
      );

      for (const refused of [own, shared]) {
        expect(refused).toMatchObject({
          status: 400,
          error: { meta: { field: 'actor_id' } },
          stored: 404,
        });
      }
    });

    test('one session in two conversations, rolling the channel back', async () => {
      const { address, conversation, sessionId } = await openDm({
        bound: true,
      });
      const twin = {
        ...address,
        id: next('addr_'),
        identifier: `telegram:dm:${80000 + sequence}`,
      };
      const { error, status, stored } = await refusal(
        importOf({
          addresses: [address, twin],
          conversations: [
            conversation,
            { ...conversation, address_id: twin.id },
          ],
        })
      );

      expect(status).toBe(409);
      expect(error).toMatchObject({
        code: 'CHANNEL_IMPORT_CONFLICT',
        meta: { session_id: sessionId },
      });
      expect(stored).toBe(404);
    });

    test('an actor created for one address that another holds', async () => {
      const { actorId, address } = await openDm({ bound: false });
      const { error, status, stored } = await refusal(
        importOf({
          addresses: [
            address,
            {
              ...address,
              id: next('addr_'),
              identifier: `telegram:dm:${80000 + sequence}`,
              actor_bound: true,
            },
          ],
        })
      );

      expect(status).toBe(409);
      expect(error.meta).toEqual({ actor_id: actorId });
      expect(stored).toBe(404);
    });

    test('an identifier the project has under another id', async () => {
      const { address } = await openDm({ bound: true });
      await send({
        id: next('chan_'),
        body: importOf({ addresses: [address] }),
      });
      const id = next('addr_');
      const { error, status, stored } = await refusal(
        importOf({ addresses: [{ ...address, id }] })
      );

      expect(status).toBe(409);
      expect(error.meta).toEqual({ address_id: id });
      expect(stored).toBe(404);
    });

    test('a channel id another project holds', async () => {
      const id = next('chan_');
      await send({ id, body: importOf() });
      const res = await send({
        id,
        body: importOf({
          project_id: project.otherProjectId,
          default: { action: 'silence' },
        }),
      });

      expect(res.status).toBe(409);
      expect(res.body.error.meta).toEqual({ channel_id: id });
    });

    test.each([
      ['channel id', 'wrong_1', {}, 'channel_id'],
      [
        'address id',
        undefined,
        {
          addresses: [
            {
              id: 'wrong_1',
              identifier: 'telegram:dm:1',
              actor_id: null,
              actor_bound: false,
            },
          ],
        },
        'addresses',
      ],
      [
        'binding to no actor',
        undefined,
        {
          addresses: [
            {
              id: 'addr_ImportedUnbound',
              identifier: 'telegram:dm:1',
              actor_id: null,
              actor_bound: true,
            },
          ],
        },
        'actor_bound',
      ],
      [
        'identifier of another kind',
        undefined,
        {
          addresses: [
            {
              id: 'addr_ImportedSlack',
              identifier: 'slack:dm:T1:U1',
              actor_id: null,
              actor_bound: false,
            },
          ],
        },
        'identifier',
      ],
      [
        'route sent twice',
        undefined,
        { routes: [{ action: 'silence' }, { action: 'silence' }] },
        'routes[1]',
      ],
    ])('a malformed %s', async (_, id, body, field) => {
      const { error, status } = await refusal(importOf(body), id);

      expect(status).toBe(400);
      expect(error).toMatchObject({
        code: 'VALIDATION_FAILED',
        meta: { field },
      });
    });

    test('a transport the kind does not have', async () => {
      const body = importOf();
      const { error, status } = await refusal({
        ...body,
        connection: {
          routing_key: 'socketed',
          transport: 'socket',
          config: {},
          credentials: { bot_token: SECRET },
        },
      });

      expect(status).toBe(400);
      expect(error.meta).toEqual({ field: 'connection.transport' });
    });

    test('a sender route that moves a shared conversation to another agent', async () => {
      const { error, status, stored } = await refusal(
        importOf({
          routes: [
            {
              surface: 'group',
              match: { sender_username: 'ana' },
              action: 'agent',
              agent_id: await project.createActingAgent(),
            },
          ],
        })
      );

      expect(status).toBe(400);
      expect(error.code).toBe('SENDER_ROUTE_AGENT_MISMATCH');
      expect(stored).toBe(404);
    });

    test('a body that names no project', async () => {
      const { error, status, stored } = await refusal(
        importOf({ project_id: undefined })
      );

      expect(status).toBe(400);
      expect(error).toMatchObject({
        code: 'VALIDATION_FAILED',
        meta: { field: 'project_id' },
      });
      expect(stored).toBe(404);
    });

    test('a project that does not exist', async () => {
      const res = await send({
        id: next('chan_'),
        body: importOf({ project_id: 'proj_missing' }),
      });

      expect(res.status).toBe(404);
    });
  });

  describe('who may call it', () => {
    test('nobody without a credential', async () => {
      const res = await testClient
        .put(`${IMPORTS}/${next('chan_')}`)
        .send(importOf());

      expect(res.status).toBe(401);
    });

    test('not a user whose policy allows the action', async () => {
      const id = next('chan_');
      const res = await authenticatedTestClient(project.userToken)
        .put(`${IMPORTS}/${id}`)
        .send(importOf());

      expect(res.status).toBe(403);
      expect((await project.admin.get(`/api/v1/channels/${id}`)).status).toBe(
        404
      );
    });

    test("not an admin's key bound to the project", async () => {
      const key = await project.admin.post('/api/v1/api-keys').send({
        name: 'channel-imports',
        project_id: project.projectId,
      });
      const id = next('chan_');
      const res = await authenticatedTestClient(key.body.key)
        .put(`${IMPORTS}/${id}`)
        .send(importOf());

      expect(key.status).toBe(201);
      expect(res.status).toBe(403);
    });
  });
});
