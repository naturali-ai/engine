import { db } from 'src/db';
import { declareOrganizationQuotaRefusals } from 'src/errors';

import {
  connectFixtureKinds,
  setupChannelProject,
  TELEGRAM_SECRET,
} from '../../fixtures/channels/connectedKinds';

/**
 * `channels` quotas: the count of active channels, for a project or every
 * project of an organization, checked before a channel's credential is
 * acquired by every write that activates one.
 */

const CHANNELS = '/api/v1/channels';

type ChannelProject = Awaited<ReturnType<typeof setupChannelProject>>;

describe('Quotas — channels', () => {
  let kinds: ReturnType<typeof connectFixtureKinds>;
  let counter = 0;

  beforeAll(() => {
    kinds = connectFixtureKinds();
  });

  beforeEach(() => {
    kinds.requests.length = 0;
  });

  afterEach(() => {
    declareOrganizationQuotaRefusals({ refusals: {} });
  });

  afterAll(() => {
    kinds.disconnect();
  });

  /** A project of its own, with a counter-unique bot per channel. */
  const fresh = async (name: string) => {
    counter += 1;
    const project = await setupChannelProject({
      prefix: `chq${counter}-${name}`,
      policyActions: ['channels:*'],
    });
    const agentId = await project.createAgent();
    const body = (over: Record<string, unknown> = {}) => {
      counter += 1;
      return {
        project_id: project.projectId,
        kind: 'telegram',
        credentials: { bot_token: `${7000 + counter}:${TELEGRAM_SECRET}` },
        default: { action: 'agent', agent_id: agentId },
        ...over,
      };
    };
    const create = (over: Record<string, unknown> = {}) => {
      return project.admin.post(CHANNELS).send(body(over));
    };
    const seed = async (over: Record<string, unknown> = {}) => {
      const res = await create(over);
      expect(res.status).toBe(201);
      return res.body.id as string;
    };
    const setActive = (id: string, active: boolean, over = {}) => {
      return project.admin.patch(`${CHANNELS}/${id}`).send({ active, ...over });
    };
    return { ...project, agentId, body, create, seed, setActive };
  };

  const projectQuota = (project: ChannelProject, body = {}) => {
    return project.admin.post('/api/v1/quotas').send({
      project_id: project.projectId,
      scope: 'project',
      metric: 'channels',
      window: 'current',
      limit: 1,
      ...body,
    });
  };

  const capProject = async (project: ChannelProject, limit: number) => {
    const res = await projectQuota(project, { limit });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const capOrganization = async (project: ChannelProject, limit: number) => {
    const organization = await project.admin
      .post('/api/v1/organizations')
      .send({ name: `Channels pool ${counter}`, owner_id: project.userId });
    expect(organization.status).toBe(201);
    const organizationId: string = organization.body.id;
    for (const id of [project.projectId, project.otherProjectId]) {
      const added = await project.admin.put(
        `/api/v1/organizations/${organizationId}/projects/${id}`
      );
      expect(added.status).toBe(204);
    }
    const quota = await project.admin.post('/api/v1/quotas').send({
      scope: 'organization',
      scope_ref: organizationId,
      metric: 'channels',
      window: 'current',
      limit,
    });
    expect(quota.status).toBe(201);
    return quota.body.id as string;
  };

  describe('POST /api/v1/quotas', () => {
    test('reports the active channels alone', async () => {
      const project = await fresh('usage');
      await project.seed();
      await project.seed({ active: false });
      const id = await capProject(project, 5);

      const read = await project.admin.get(`/api/v1/quotas/${id}`);
      expect(read.status).toBe(200);
      expect(read.body.current_usage).toEqual({
        window_key: 'current',
        count: 1,
        resets_at: null,
      });
    });

    test.each([
      ['a windowed window', { window: 'calendar_month' }],
      ['monitor mode', { mode: 'monitor' }],
      ['a fractional limit', { limit: 1.5 }],
      ['an agent scope', { scope: 'agent' }],
    ])('400 for %s', async (_name, body) => {
      const project = await fresh('shape');
      const res = await projectQuota(project, body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });
  });

  describe('a project quota', () => {
    test('refuses the create past the cap before the provider is asked', async () => {
      const project = await fresh('create');
      const first = await project.seed();
      const quotaId = await capProject(project, 1);
      kinds.requests.length = 0;

      const refused = await project.create();
      expect(refused.status).toBe(429);
      expect(refused.body.error.code).toBe('QUOTA_EXCEEDED');
      expect(refused.body.error.meta).toMatchObject({
        quota_id: quotaId,
        metric: 'channels',
        limit: 1,
        used: 1,
      });
      expect(refused.headers['retry-after']).toBeUndefined();
      expect(kinds.requests).toEqual([]);

      expect((await project.setActive(first, false)).status).toBe(200);
      expect((await project.create()).status).toBe(201);
    });

    test('a channel created disabled takes no slot, and enabling it does', async () => {
      const project = await fresh('enable');
      await project.seed();
      await capProject(project, 1);
      const disabled = await project.seed({ active: false });
      kinds.requests.length = 0;

      const refused = await project.setActive(disabled, true, {
        credentials: { bot_token: `1:${TELEGRAM_SECRET}` },
      });
      expect(refused.status).toBe(429);
      expect(refused.body.error.code).toBe('QUOTA_EXCEEDED');
      expect(kinds.requests).toEqual([]);
      const read = await project.admin.get(`${CHANNELS}/${disabled}`);
      expect(read.body.active).toBe(false);
    });

    test('over the cap, an active channel is still edited and restated active', async () => {
      const project = await fresh('restate');
      const id = await project.seed();
      await project.seed();
      await capProject(project, 1);

      const res = await project.setActive(id, true, {
        max_context_messages: 7,
      });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ active: true, max_context_messages: 7 });
    });

    test('concurrent creates and enables never pass the last slot', async () => {
      const project = await fresh('race');
      const disabled = [
        await project.seed({ active: false }),
        await project.seed({ active: false }),
      ];
      await capProject(project, 1);

      const results = await Promise.all([
        ...disabled.map((id) => {
          return project.setActive(id, true);
        }),
        project.create(),
        project.create(),
        project.create(),
      ]);
      const refused = results.filter((res) => {
        return res.status === 429;
      });
      expect(refused).toHaveLength(4);
      const { projectId } = await db.Channel.findOne({
        where: { publicId: disabled[0] },
        rejectOnEmpty: true,
      });
      expect(
        await db.Channel.count({ where: { projectId, active: true } })
      ).toBe(1);
    });

    test('a channel the provider refuses takes no slot', async () => {
      const project = await fresh('refused');
      await capProject(project, 1);
      kinds.refuse('setWebhook');
      const failed = await project.create();
      kinds.allow('setWebhook');
      expect(failed.status).toBe(400);

      expect((await project.create()).status).toBe(201);
    });

    test('refuses the channel a formation creates', async () => {
      const project = await fresh('formation');
      await project.seed();
      await capProject(project, 1);
      const { project_id: _project, ...properties } = project.body();

      const res = await project.admin.post('/api/v1/formations').send({
        project_id: project.projectId,
        name: 'chq-formation',
        template: { resources: { Line: { type: 'channel', properties } } },
      });
      expect(res.body.status).toBe('failed');
      expect(JSON.stringify(res.body)).toContain('QUOTA_EXCEEDED');
    });

    test('refuses the channel a builtin tool creates', async () => {
      const project = await fresh('builtin');
      await project.seed();
      await capProject(project, 1);
      const toolId = await project.post('/api/v1/tools', {
        project_id: project.projectId,
        name: 'chq-connect',
        type: 'builtin',
        description: 'Connects a channel',
        actions: ['create-channel'],
      });
      kinds.requests.length = 0;

      const res = await project.admin
        .post(`/api/v1/tools/${toolId}/call`)
        .send({ action: 'create-channel', input: project.body() });
      expect(JSON.stringify(res.body)).toContain('QUOTA_EXCEEDED');
      expect(kinds.requests).toEqual([]);
    });
  });

  describe('an organization quota', () => {
    test('sums its projects and answers the refusal the deployment registers', async () => {
      const project = await fresh('org');
      await project.seed();
      await capOrganization(project, 2);
      const other = { project_id: project.otherProjectId };
      const silent = { ...other, default: { action: 'silence' } };
      await project.seed(silent);

      const refused = await project.create(silent);
      expect(refused.status).toBe(429);
      expect(refused.body.error.meta).toEqual({
        metric: 'channels',
        limit: 2,
        used: 2,
      });

      declareOrganizationQuotaRefusals({
        refusals: {
          channels: {
            code: 'PLAN_LIMIT_REACHED',
            status: 403,
            hint: 'Upgrade for more channels.',
            meta: { resource: 'channels' },
          },
        },
      });
      const planned = await project.create(silent);
      expect(planned.status).toBe(403);
      expect(planned.body.error).toMatchObject({
        code: 'PLAN_LIMIT_REACHED',
        hint: 'Upgrade for more channels.',
        meta: { resource: 'channels', metric: 'channels', limit: 2, used: 2 },
      });
    });
  });

  describe("with the operator's tag prefix set", () => {
    const PREFIX_ENV = 'NATURALI_ENGINE_SYSTEM_TAG_PREFIX';
    const configured = process.env[PREFIX_ENV];

    beforeAll(() => {
      process.env[PREFIX_ENV] = 'platform_';
    });

    afterAll(() => {
      if (configured === undefined) delete process.env[PREFIX_ENV];
      else process.env[PREFIX_ENV] = configured;
    });

    test('the operator disables a channel, says why in its system tags and enables it', async () => {
      const project = await fresh('operator');
      const id = await project.seed();
      const tags = `${CHANNELS}/${id}/system-tags`;

      expect((await project.setActive(id, false)).status).toBe(200);
      const tagged = await project.admin
        .put(tags)
        .send({ platform_disabled_by: 'downgrade' });
      expect(tagged.status).toBe(200);
      const read = await project.admin.get(`${CHANNELS}/${id}`);
      expect(read.body).toMatchObject({
        active: false,
        system_tags: { platform_disabled_by: 'downgrade' },
      });

      expect((await project.setActive(id, true)).status).toBe(200);
      const enabled = await project.admin.get(`${CHANNELS}/${id}`);
      expect(enabled.body.active).toBe(true);
    });
  });
});
