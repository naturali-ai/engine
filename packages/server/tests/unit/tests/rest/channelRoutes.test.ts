import { createScopedPrincipal } from '../../fixtures/bootstrap';
import {
  connectFixtureKinds,
  setupChannelProject,
} from '../../fixtures/channels/connectedKinds';
import { authenticatedTestClient, testClient } from '../../testClient';

const ROUTES = '/api/v1/channel-routes';

const idsOf = (body: { data: { id: string }[] }): string[] => {
  return body.data.map(({ id }) => {
    return id;
  });
};

describe('Channel routes API', () => {
  let kinds: ReturnType<typeof connectFixtureKinds>;
  let project: Awaited<ReturnType<typeof setupChannelProject>>;
  let agentId: string;
  let otherAgentId: string;
  let channelId: string;

  const createRoute = (body: Record<string, unknown>) => {
    return project.admin
      .post(ROUTES)
      .send({ channel_id: channelId, action: 'silence', ...body });
  };

  beforeAll(async () => {
    kinds = connectFixtureKinds();
    project = await setupChannelProject({
      prefix: 'chroutes',
      policyActions: [
        'channel-routes:ListChannelRoutes',
        'channel-routes:GetChannelRoute',
        'channel-routes:CreateChannelRoute',
        'channel-routes:UpdateChannelRoute',
        'channel-routes:DeleteChannelRoute',
      ],
    });
    agentId = await project.createActingAgent();
    otherAgentId = await project.createActingAgent();
  });

  beforeEach(async () => {
    channelId = await project.createTelegramChannel({ agentId });
  });

  afterAll(() => {
    kinds.disconnect();
  });

  describe('POST /channel-routes', () => {
    test('answers a surface and match with an action', async () => {
      const res = await createRoute({
        surface: 'group',
        match: { address_known: false },
        priority: 3,
        action: 'message',
        text: 'Hello.',
        repeat: { after_seconds: 3600 },
      });

      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        project_id: project.projectId,
        channel_id: channelId,
        surface: 'group',
        match: { address_known: false },
        priority: 3,
        active: true,
        action: 'message',
        agent_id: null,
        text: 'Hello.',
        repeat: { after_seconds: 3600 },
        warnings: [],
      });
      expect(res.body.srn).toBe(
        `srn:project/${project.projectId}/channel/${channelId}/channel_route/${res.body.id}`
      );
    });

    test.each([
      [{ surface: 'forum' }, 'UNKNOWN_SURFACE'],
      [{ match: { mood: 'good' } }, 'UNKNOWN_PREDICATE'],
      [{ match: { address_known: 'yes' } }, 'UNKNOWN_PREDICATE'],
      [{ match: { sender_username: '' } }, 'UNKNOWN_PREDICATE'],
      [{ match: { sender_has_identity: 'X Y' } }, 'UNKNOWN_PREDICATE'],
      [{ action: 'agent' }, 'VALIDATION_FAILED'],
      [{ config: { nothing: 1 } }, 'UNKNOWN_CONFIG_KEY'],
    ])('refuses %j with %s', async (body, code) => {
      const res = await createRoute(body);

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe(code);
    });

    test('refuses a second active route on the same surface and match', async () => {
      const body = {
        surface: 'group',
        match: { address_known: true, sender_username: 'ana' },
      };
      const first = await createRoute(body);
      const second = await createRoute({
        surface: 'group',
        match: { sender_username: 'ana', address_known: true },
      });
      const idle = await createRoute({ ...body, active: false });

      expect(second.status).toBe(409);
      expect(second.body.error).toMatchObject({
        code: 'ROUTE_CONFLICT',
        meta: { channel_route_id: first.body.id },
      });
      expect(idle.status).toBe(201);
    });

    test('warns of a surface the channel’s settings never deliver', async () => {
      const deaf = await project.createTelegramChannel({
        agentId,
        body: { credentials: { bot_token: '77:nogroups' } },
      });
      const res = await createRoute({ channel_id: deaf, surface: 'group' });

      expect(res.status).toBe(201);
      expect(res.body.warnings).toEqual([
        { code: 'unreachable_surface', message: expect.any(String) },
      ]);
    });

    test('holds its writer to running the agent it names', async () => {
      const client = authenticatedTestClient(project.userToken);
      const refused = await client.post(ROUTES).send({
        channel_id: channelId,
        surface: 'dm',
        action: 'agent',
        agent_id: agentId,
      });
      const silent = await client
        .post(ROUTES)
        .send({ channel_id: channelId, surface: 'dm', action: 'silence' });

      expect(refused.status).toBe(403);
      expect(refused.body.error.meta.action).toBe(
        'agents:CreateAgentGeneration'
      );
      expect(silent.status).toBe(201);
    });

    test('is 401 without a credential and 404 for a channel the caller cannot see', async () => {
      const body = { channel_id: channelId, action: 'silence' };
      const noPerm = authenticatedTestClient(project.noPermToken);

      expect((await testClient.post(ROUTES).send(body)).status).toBe(401);
      expect((await noPerm.post(ROUTES).send(body)).status).toBe(404);
      expect((await createRoute({ channel_id: 'chan_missing' })).status).toBe(
        404
      );
    });
  });

  describe('a route chosen by who sends, where several people write', () => {
    const bySender = (body: Record<string, unknown> = {}) => {
      return {
        surface: 'group',
        match: { sender_username: 'ana' },
        action: 'agent',
        agent_id: otherAgentId,
        ...body,
      };
    };

    test('may not move the conversation to another agent', async () => {
      const res = await createRoute(bySender());

      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({
        code: 'SENDER_ROUTE_AGENT_MISMATCH',
        meta: { surface: 'group', action: 'agent', agent_id: agentId },
      });
      const list = await project.admin.get(`${ROUTES}?channel_id=${channelId}`);
      expect(list.body.data).toEqual([]);
    });

    test('may where one person writes, or with the same agent, or without one', async () => {
      const alone = await createRoute(bySender({ surface: 'dm' }));
      const same = await createRoute(bySender({ agent_id: agentId }));
      const silent = await createRoute({
        surface: 'group',
        match: { sender_username: 'bia' },
      });

      expect([alone.status, same.status, silent.status]).toEqual([
        201, 201, 201,
      ]);
    });

    test('may name the agent of the route that always opens its conversations', async () => {
      const opener = await createRoute({
        surface: 'group',
        action: 'agent',
        agent_id: otherAgentId,
      });
      const sender = await createRoute(bySender());
      const removed = await project.admin.delete(`${ROUTES}/${opener.body.id}`);

      expect(opener.status).toBe(201);
      expect(sender.status).toBe(201);
      expect(removed.status).toBe(400);
      expect(removed.body.error.code).toBe('SENDER_ROUTE_AGENT_MISMATCH');
    });

    test('is read only over the conversations both can match', async () => {
      const opener = await createRoute({
        surface: 'group',
        match: { address_known: true },
        action: 'agent',
        agent_id: otherAgentId,
      });
      const stranger = await createRoute({
        match: { address_known: false },
        action: 'agent',
        agent_id: agentId,
      });
      const elsewhere = await createRoute(
        bySender({
          match: { sender_username: 'ana', address_known: false },
          agent_id: agentId,
        })
      );
      const narrower = await createRoute(
        bySender({ match: { sender_username: 'ana', address_known: true } })
      );
      const wider = await createRoute(
        bySender({ match: { sender_username: 'bia' } })
      );

      expect(opener.status).toBe(201);
      expect(stranger.status).toBe(201);
      expect(elsewhere.status).toBe(201);
      expect(narrower.status).toBe(201);
      expect(wider.status).toBe(400);
      expect(wider.body.error.code).toBe('SENDER_ROUTE_AGENT_MISMATCH');
    });

    test('ignores a route a more specific one always answers before', async () => {
      const everywhere = await createRoute({
        action: 'agent',
        agent_id: agentId,
      });
      const refused = await createRoute(bySender());
      const opener = await createRoute({
        surface: 'group',
        action: 'agent',
        agent_id: otherAgentId,
      });
      const sender = await createRoute(bySender());

      expect(everywhere.status).toBe(201);
      expect(refused.status).toBe(400);
      expect(opener.status).toBe(201);
      expect(sender.status).toBe(201);
    });

    test('may not differ from another chosen by sender', async () => {
      const first = await createRoute(bySender({ agent_id: agentId }));
      const second = await createRoute(
        bySender({ match: { sender_username: 'bia' }, action: 'oneshot' })
      );

      expect(first.status).toBe(201);
      expect(second.status).toBe(400);
      expect(second.body.error.code).toBe('SENDER_ROUTE_AGENT_MISMATCH');
    });

    test('is checked again when the default or a route changes', async () => {
      const sender = await createRoute(bySender({ agent_id: agentId }));
      const byDefault = await project.admin
        .patch(`/api/v1/channels/${channelId}`)
        .send({ default: { action: 'agent', agent_id: otherAgentId } });
      const byRoute = await project.admin
        .patch(`${ROUTES}/${sender.body.id}`)
        .send({ agent_id: otherAgentId });
      const channel = await project.admin.get(`/api/v1/channels/${channelId}`);

      expect(byDefault.status).toBe(400);
      expect(byRoute.status).toBe(400);
      expect(channel.body.default.agent_id).toBe(agentId);
    });
  });

  describe('GET /channel-routes', () => {
    test('lists one channel’s, or every channel’s of the project', async () => {
      const other = await project.createTelegramChannel({ agentId });
      const mine = (await createRoute({})).body.id;
      const theirs = (await createRoute({ channel_id: other })).body.id;
      const one = await project.admin.get(`${ROUTES}?channel_id=${channelId}`);
      const all = await project.admin.get(
        `${ROUTES}?project_id=${project.projectId}&limit=100`
      );

      expect(idsOf(one.body)).toEqual([mine]);
      expect(idsOf(all.body)).toEqual(expect.arrayContaining([mine, theirs]));
    });

    test('a principal of one project sees no route of another', async () => {
      const foreign = await project.post('/api/v1/channels', {
        project_id: project.otherProjectId,
        kind: 'telegram',
        credentials: { bot_token: '9001:foreign' },
        default: { action: 'silence' },
      });
      const hidden = (await createRoute({ channel_id: foreign })).body.id;
      const shown = (await createRoute({})).body.id;
      const token = await createScopedPrincipal({
        adminToken: project.adminToken,
        projectId: project.projectId,
        username: 'chroutesscoped',
        actions: [
          'channel-routes:ListChannelRoutes',
          'channel-routes:GetChannelRoute',
        ],
      });
      const scoped = authenticatedTestClient(token);
      const list = await scoped.get(`${ROUTES}?limit=100`);

      expect(list.status).toBe(200);
      expect(idsOf(list.body)).toContain(shown);
      expect(idsOf(list.body)).not.toContain(hidden);
      expect((await scoped.get(`${ROUTES}/${hidden}`)).status).toBe(404);
      expect((await scoped.get(`${ROUTES}/${shown}`)).status).toBe(200);
      expect((await scoped.get(`${ROUTES}?channel_id=${foreign}`)).status).toBe(
        404
      );
    });
  });

  describe('PATCH /channel-routes/{channel_route_id}', () => {
    test('changes the fields sent and keeps the rest', async () => {
      const { body } = await createRoute({
        surface: 'dm',
        action: 'agent',
        agent_id: agentId,
        language: 'pt-BR',
      });
      const res = await project.admin
        .patch(`${ROUTES}/${body.id}`)
        .send({ priority: 5, active: false });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        surface: 'dm',
        priority: 5,
        active: false,
        action: 'agent',
        agent_id: agentId,
        language: 'pt-BR',
      });
    });

    test('a new action drops what it does not read', async () => {
      const { body } = await createRoute({
        surface: 'dm',
        action: 'agent',
        agent_id: agentId,
        config: { connection_notice: true },
      });
      const res = await project.admin
        .patch(`${ROUTES}/${body.id}`)
        .send({ action: 'message', text: 'Closed.' });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        action: 'message',
        agent_id: null,
        text: 'Closed.',
        repeat: 'every',
        config: null,
      });
    });

    test('refuses taking the surface and match of another active route', async () => {
      await createRoute({ surface: 'dm' });
      const { body } = await createRoute({ surface: 'group' });
      const res = await project.admin
        .patch(`${ROUTES}/${body.id}`)
        .send({ surface: 'dm' });

      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('ROUTE_CONFLICT');
    });
  });

  test('DELETE removes the route, and deleting its channel does too', async () => {
    const first = (await createRoute({ surface: 'dm' })).body.id;
    const second = (await createRoute({ surface: 'group' })).body.id;

    expect((await project.admin.delete(`${ROUTES}/${first}`)).status).toBe(204);
    expect((await project.admin.get(`${ROUTES}/${first}`)).status).toBe(404);
    expect(
      (await project.admin.delete(`/api/v1/channels/${channelId}`)).status
    ).toBe(204);
    expect((await project.admin.get(`${ROUTES}/${second}`)).status).toBe(404);
  });
});
