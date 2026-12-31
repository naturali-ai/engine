import { db } from 'src/db';

import { createScopedPrincipal } from '../../fixtures/bootstrap';
import {
  connectFixtureKinds,
  setupChannelProject,
  TELEGRAM_SECRET,
} from '../../fixtures/channels/connectedKinds';
import { secretSentinel } from '../../fixtures/secretSentinel';
import { authenticatedTestClient, loginAs, testClient } from '../../testClient';

const CHANNELS = '/api/v1/channels';

const ACTIONS = [
  'channels:ListChannels',
  'channels:GetChannel',
  'channels:CreateChannel',
  'channels:UpdateChannel',
  'channels:DeleteChannel',
  'channels:ListChannelKinds',
];

describe('Channels API', () => {
  let kinds: ReturnType<typeof connectFixtureKinds>;
  let project: Awaited<ReturnType<typeof setupChannelProject>>;
  let agentId: string;
  let bot = 0;

  const telegram = (body: Record<string, unknown> = {}) => {
    bot += 1;
    return {
      project_id: project.projectId,
      kind: 'telegram',
      credentials: { bot_token: `${bot}:${TELEGRAM_SECRET}` },
      default: { action: 'agent', agent_id: agentId },
      ...body,
    };
  };

  beforeAll(async () => {
    kinds = connectFixtureKinds();
    project = await setupChannelProject({
      prefix: 'channels',
      policyActions: ACTIONS,
    });
    agentId = await project.createActingAgent();
  });

  beforeEach(() => {
    kinds.requests.length = 0;
  });

  afterAll(() => {
    kinds.disconnect();
  });

  describe('POST /channels', () => {
    test('connects the account and answers it without its credentials', async () => {
      const body = telegram({ max_context_messages: 20 });
      const res = await project.admin.post(CHANNELS).send(body);

      expect(res.status).toBe(201);
      expect(res.body.id).toMatch(/^chan_/);
      expect(res.body).toMatchObject({
        project_id: project.projectId,
        kind: 'telegram',
        active: true,
        config: { username: `bot${bot}`, joins_groups: true },
        has_credential: true,
        default: { action: 'agent', agent_id: agentId, text: null },
        max_context_messages: 20,
        session_inactivity_ttl_seconds: null,
        system_tags: {},
        warnings: [],
      });
      expect(JSON.stringify(res.body)).not.toContain(TELEGRAM_SECRET);
      expect(
        kinds.requests.map(({ method }) => {
          return method;
        })
      ).toEqual(['getMe', 'setWebhook']);
    });

    test('no read of a channel returns what it was connected with', async () => {
      const secret = secretSentinel({ label: 'T0SECRET' });
      const id = await project.post(CHANNELS, {
        ...telegram(),
        kind: 'slack',
        credentials: { bot_token: secret },
        config: { note: 'kept by the kind alone' },
      });
      const read = await project.admin.get(`${CHANNELS}/${id}`);
      const list = await project.admin.get(
        `${CHANNELS}?project_id=${project.projectId}`
      );
      const update = await project.admin
        .patch(`${CHANNELS}/${id}`)
        .send({ credentials: { bot_token: secret } });

      expect(read.body.config).toEqual({
        team_id: 'T0SECRET',
        bot_user_id: 'UBOT',
      });
      for (const res of [read, list, update]) {
        expect(res.status).toBe(200);
        expect(JSON.stringify(res.body)).not.toContain(secret);
      }
      const row = await db.Channel.findOne({ where: { publicId: id } });
      expect(JSON.stringify(row?.toJSON())).not.toContain(secret);
    });

    test('refuses a kind this deployment does not connect', async () => {
      const res = await project.admin
        .post(CHANNELS)
        .send(telegram({ kind: 'pigeon' }));

      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({
        code: 'UNKNOWN_CHANNEL_KIND',
        meta: {
          kind: 'pigeon',
          kinds: expect.arrayContaining(['slack', 'telegram']),
        },
      });
    });

    test('refuses an account another channel holds, in any project', async () => {
      const body = telegram();
      await project.post(CHANNELS, body);
      const res = await project.admin.post(CHANNELS).send({
        ...body,
        project_id: project.otherProjectId,
        default: { action: 'silence' },
      });

      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('CHANNEL_ALREADY_CONNECTED');
    });

    test('leaves nothing behind when the provider refuses to be set up', async () => {
      const before = await db.Channel.count();
      kinds.refuse('setWebhook');
      const res = await project.admin.post(CHANNELS).send(telegram());
      kinds.allow('setWebhook');

      expect(res.status).toBe(400);
      expect(await db.Channel.count()).toBe(before);
      expect(kinds.requests.at(-1)?.method).toBe('deleteWebhook');
    });

    test('says that an agent running as its caller has no tools here', async () => {
      const id = await project.createAgent({
        run_as: 'caller',
        tool_bindings: [{ tool_id: project.toolId }],
      });
      const res = await project.admin
        .post(CHANNELS)
        .send(telegram({ default: { action: 'agent', agent_id: id } }));

      expect(res.status).toBe(201);
      expect(res.body.warnings).toEqual([
        {
          code: 'agent_without_tools',
          message: expect.stringContaining('`run_as` to `agent`'),
        },
      ]);
    });

    test('says nothing of an agent running as its caller that has no tools', async () => {
      const id = await project.createAgent({ run_as: 'caller' });
      const res = await project.admin
        .post(CHANNELS)
        .send(telegram({ default: { action: 'agent', agent_id: id } }));

      expect(res.status).toBe(201);
      expect(res.body.warnings).toEqual([]);
    });

    test.each([
      [{ action: 'agent' }, 'agent_id'],
      [{ action: 'message' }, 'text'],
      [{ action: 'silence', text: 'Hi' }, 'text'],
      [{ action: 'message', text: 'Hi', agent_id: 'agent_x' }, 'agent_id'],
      [{ action: 'oneshot', agent_id: 'agent_x', repeat: 'once' }, 'repeat'],
    ])('refuses the default %j, naming %s', async (body, field) => {
      const res = await project.admin
        .post(CHANNELS)
        .send(telegram({ default: body }));

      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({
        code: 'VALIDATION_FAILED',
        meta: { field },
      });
      expect(kinds.requests).toEqual([]);
    });

    test.each([
      [{ misspelled: true }, 'misspelled'],
      [{ 'telegram.group_replies': 'all' }, 'telegram.group_replies'],
      [{ telegram: { group_replies: 'some' } }, 'telegram.group_replies'],
      [{ telegram: { nothing: 1 } }, 'telegram.nothing'],
      [{ telegram: 'all' }, 'telegram'],
      [{ connection_notice: 'yes' }, 'connection_notice'],
    ])('refuses the action config %j, naming %s', async (config, key) => {
      const res = await project.admin.post(CHANNELS).send(
        telegram({
          default: { action: 'agent', agent_id: agentId, config },
        })
      );

      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({
        code: 'UNKNOWN_CONFIG_KEY',
        meta: { key },
      });
    });

    test('refuses a config key the action does not read', async () => {
      const res = await project.admin.post(CHANNELS).send(
        telegram({
          default: {
            action: 'message',
            text: 'Hi',
            config: { telegram: { group_replies: 'all' } },
          },
        })
      );

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('UNKNOWN_CONFIG_KEY');
    });

    test('stores the config keys an action reads', async () => {
      const config = {
        connection_notice: true,
        telegram: { group_replies: 'mentions', disable_link_preview: true },
      };
      const res = await project.admin.post(CHANNELS).send(
        telegram({
          default: { action: 'agent', agent_id: agentId, config },
        })
      );

      expect(res.status).toBe(201);
      expect(res.body.default.config).toEqual(config);
    });

    test.each([
      [['How do I start?', 'What is new?'], 201],
      [['How do I start?', 1], 400],
      ['How do I start?', 400],
    ])(
      'a list key takes a list of texts: %j is %i',
      async (prompts, status) => {
        const res = await project.admin.post(CHANNELS).send({
          project_id: project.projectId,
          kind: 'slack',
          credentials: { bot_token: 'T0LIST*secret*' },
          default: {
            action: 'agent',
            agent_id: agentId,
            config: { slack: { suggested_prompts: prompts } },
          },
        });

        expect(res.status).toBe(status);
      }
    );

    test('refuses an agent the project does not have', async () => {
      const res = await project.admin
        .post(CHANNELS)
        .send(
          telegram({ default: { action: 'agent', agent_id: 'agent_missing' } })
        );

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('AGENT_NOT_FOUND');
    });

    test('holds its writer to running the agent it names', async () => {
      const refused = await authenticatedTestClient(project.userToken)
        .post(CHANNELS)
        .send(telegram());
      const silent = await authenticatedTestClient(project.userToken)
        .post(CHANNELS)
        .send(telegram({ default: { action: 'silence' } }));

      expect(refused.status).toBe(403);
      expect(refused.body.error.meta.action).toBe(
        'agents:CreateAgentGeneration'
      );
      expect(silent.status).toBe(201);
    });

    test('is 401 without a credential and 403 without the action', async () => {
      expect((await testClient.post(CHANNELS).send(telegram())).status).toBe(
        401
      );
      const res = await authenticatedTestClient(project.noPermToken)
        .post(CHANNELS)
        .send(telegram());
      expect(res.status).toBe(403);
    });
  });

  describe('GET /channels', () => {
    test('lists only the channels of the projects the caller reaches', async () => {
      const own = await project.post(CHANNELS, telegram());
      const other = await project.post(
        CHANNELS,
        telegram({
          project_id: project.otherProjectId,
          default: { action: 'silence' },
        })
      );
      const token = await createScopedPrincipal({
        adminToken: project.adminToken,
        projectId: project.projectId,
        username: 'channelsscoped',
        actions: ['channels:ListChannels', 'channels:GetChannel'],
      });
      const scoped = authenticatedTestClient(token);
      const list = await scoped.get(`${CHANNELS}?limit=100`);

      expect(list.status).toBe(200);
      const ids = list.body.data.map((channel: { id: string }) => {
        return channel.id;
      });
      expect(ids).toContain(own);
      expect(ids).not.toContain(other);
      expect((await scoped.get(`${CHANNELS}/${own}`)).status).toBe(200);
      expect((await scoped.get(`${CHANNELS}/${other}`)).status).toBe(404);
    });

    test('leaves out the one channel a policy denies', async () => {
      const shown = await project.post(CHANNELS, telegram());
      const denied = await project.post(CHANNELS, telegram());
      const user = await project.post('/api/v1/users', {
        username: 'channelsone',
        password: 'channelsonepass',
      });
      const policy = await project.post('/api/v1/policies', {
        document: {
          statement: [
            {
              effect: 'Allow',
              action: ['channels:ListChannels'],
              resource: [`srn:project/${project.projectId}`],
            },
            {
              effect: 'Deny',
              action: ['channels:ListChannels'],
              resource: [`srn:project/${project.projectId}/channel/${denied}`],
            },
          ],
        },
      });
      await project.admin
        .put(`/api/v1/users/${user}/policies`)
        .send({ policy_ids: [policy] });
      const client = authenticatedTestClient(
        await loginAs('channelsone', 'channelsonepass')
      );
      const list = await client.get(`${CHANNELS}?limit=100`);

      expect(list.status).toBe(200);
      const ids = list.body.data.map((channel: { id: string }) => {
        return channel.id;
      });
      expect(ids).toContain(shown);
      expect(ids).not.toContain(denied);
    });

    test('is empty for a caller no policy lets list', async () => {
      const res = await authenticatedTestClient(project.noPermToken).get(
        CHANNELS
      );

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual([]);
    });
  });

  describe('PATCH /channels/{channel_id}', () => {
    test('changes what it names and nothing else', async () => {
      const id = await project.post(CHANNELS, telegram());
      const res = await project.admin.patch(`${CHANNELS}/${id}`).send({
        active: false,
        session_inactivity_ttl_seconds: 600,
      });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        active: false,
        session_inactivity_ttl_seconds: 600,
        default: { action: 'agent', agent_id: agentId },
        has_credential: true,
      });
    });

    test('replaces the default whole', async () => {
      const id = await project.post(
        CHANNELS,
        telegram({
          default: {
            action: 'agent',
            agent_id: agentId,
            language: 'pt-BR',
            on_error_text: 'Try again later.',
            refusal_texts: { unpayable: 'Add credit.' },
          },
        })
      );
      const res = await project.admin
        .patch(`${CHANNELS}/${id}`)
        .send({ default: { action: 'message', text: 'We are closed.' } });

      expect(res.status).toBe(200);
      expect(res.body.default).toEqual({
        action: 'message',
        agent_id: null,
        text: 'We are closed.',
        repeat: 'every',
        language: null,
        config: null,
        on_error_text: null,
        refusal_texts: null,
      });
    });

    test.each([
      ['a reason it does not know', { refusal_texts: { quota: 'Later.' } }],
      ['an empty text', { refusal_texts: { unlinked: ' ' } }],
      ['a text that is no string', { refusal_texts: { unpayable: 5 } }],
      ['a list', { refusal_texts: ['Later.'] }],
    ])('refuses refusal texts of %s', async (_what, texts) => {
      const id = await project.post(CHANNELS, telegram());
      const res = await project.admin.patch(`${CHANNELS}/${id}`).send({
        default: { action: 'message', text: 'We are closed.', ...texts },
      });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expect(res.body.error.message).toContain('refusal_texts');
    });

    test('an account another channel holds is refused on update too', async () => {
      const held = telegram();
      await project.post(CHANNELS, held);
      const id = await project.post(CHANNELS, telegram());
      const res = await project.admin
        .patch(`${CHANNELS}/${id}`)
        .send({ credentials: held.credentials });

      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('CHANNEL_ALREADY_CONNECTED');
    });

    test('holds its writer to the stored agent an edit leaves alone', async () => {
      const id = await project.post(CHANNELS, telegram());
      const res = await authenticatedTestClient(project.userToken)
        .patch(`${CHANNELS}/${id}`)
        .send({ active: false });

      expect(res.status).toBe(403);
      expect(res.body.error.meta.action).toBe('agents:CreateAgentGeneration');
    });

    test('refuses a field a channel does not have', async () => {
      const id = await project.post(CHANNELS, telegram());
      const res = await project.admin
        .patch(`${CHANNELS}/${id}`)
        .send({ policy_ids: [] });

      expect(res.status).toBe(400);
    });

    test('is 404 for a channel that does not exist', async () => {
      const res = await project.admin
        .patch(`${CHANNELS}/chan_missing`)
        .send({ active: false });

      expect(res.status).toBe(404);
    });
  });

  describe('system tags', () => {
    const PREFIX_ENV = 'NATURALI_ENGINE_SYSTEM_TAG_PREFIX';

    beforeAll(() => {
      process.env[PREFIX_ENV] = 'platform_';
    });

    afterAll(() => {
      delete process.env[PREFIX_ENV];
    });

    test('the operator writes them and a channel shows them', async () => {
      const id = await project.post(CHANNELS, telegram());
      const written = await project.admin
        .put(`${CHANNELS}/${id}/system-tags`)
        .send({ platform_plan: 'free' });
      const read = await project.admin.get(`${CHANNELS}/${id}`);

      expect(written.status).toBe(200);
      expect(read.body.system_tags).toEqual({ platform_plan: 'free' });
    });

    test('a project user does not', async () => {
      const id = await project.post(CHANNELS, telegram());
      const res = await authenticatedTestClient(project.userToken)
        .put(`${CHANNELS}/${id}/system-tags`)
        .send({ platform_plan: 'free' });

      expect(res.status).toBe(403);
    });
  });

  describe('DELETE /channels/{channel_id}', () => {
    test('disconnects the account, even when its provider refuses', async () => {
      const body = telegram();
      const id = await project.post(CHANNELS, body);
      kinds.refuse('deleteWebhook');
      const res = await project.admin.delete(`${CHANNELS}/${id}`);
      kinds.allow('deleteWebhook');

      expect(res.status).toBe(204);
      expect((await project.admin.get(`${CHANNELS}/${id}`)).status).toBe(404);
      expect((await project.admin.post(CHANNELS).send(body)).status).toBe(201);
    });

    test('is 404 for a caller that cannot see it', async () => {
      const id = await project.post(CHANNELS, telegram());
      const res = await authenticatedTestClient(project.noPermToken).delete(
        `${CHANNELS}/${id}`
      );

      expect(res.status).toBe(404);
    });
  });

  describe('GET /channel-kinds', () => {
    test('describes what each kind routes on and reads', async () => {
      const res = await project.admin.get('/api/v1/channel-kinds');

      expect(res.status).toBe(200);
      expect(
        res.body.data.map((kind: { kind: string }) => {
          return kind.kind;
        })
      ).toEqual(expect.arrayContaining(['slack', 'telegram']));
      const telegramKind = res.body.data.find(({ kind }: { kind: string }) => {
        return kind === 'telegram';
      });
      expect(telegramKind.surfaces).toContainEqual({
        name: 'topic',
        title: 'Group topic',
        audience: 'many',
        place_prefix: 'group',
      });
      expect(telegramKind.predicates).toContainEqual({
        name: 'sender_username',
        type: 'string',
        reads: 'sender',
      });
      expect(telegramKind.config_keys).toContainEqual({
        namespace: 'telegram',
        name: 'group_replies',
        schema: { type: 'string', enum: ['mentions', 'all'] },
        actions: ['agent', 'oneshot'],
      });
    });

    test('is empty for a caller no policy lets read them', async () => {
      const res = await authenticatedTestClient(project.noPermToken).get(
        '/api/v1/channel-kinds'
      );

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual([]);
    });
  });

  describe('an agent a channel answers with', () => {
    test('is deleted only by force, which leaves the channel with none', async () => {
      const id = await project.createActingAgent();
      const channelId = await project.createTelegramChannel({ agentId: id });
      const refused = await project.admin.delete(`/api/v1/agents/${id}`);
      const forced = await project.admin.delete(
        `/api/v1/agents/${id}?force=true`
      );
      const read = await project.admin.get(`${CHANNELS}/${channelId}`);

      expect(refused.status).toBe(409);
      expect(refused.body.error.meta.channel_action_count).toBe(1);
      expect(forced.status).toBe(204);
      expect(read.status).toBe(200);
      expect(read.body.default.agent_id).toBe(id);
    });
  });
});
