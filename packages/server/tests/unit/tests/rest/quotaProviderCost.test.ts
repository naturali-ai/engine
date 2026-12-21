import { db } from 'src/db';
import { declareOrganizationQuotaRefusals } from 'src/errors';
import { eventBus, type NaturaliEngineEvent } from 'src/lib/eventBus';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { freshProjectAndAgent, seedUsageEvent } from '../../fixtures/quotaSeed';
import {
  startStubChatProvider,
  type StubChatProvider,
} from '../../fixtures/stubChatProvider';
import { authenticatedTestClient, testClient } from '../../testClient';

/**
 * `cost_usd` quotas that name providers: an `ai_provider` scope caps one
 * provider in a project, a provider-tag selector narrows a project's or an
 * organization's cap, and an organization's cap sums every project in it.
 * Usage rows are seeded directly; the stub's model is priced at zero, so an
 * admitted generation moves no total.
 */

const ADMIT_MODEL = 'quota-provider-model';
const PREFIX_ENV = 'NATURALI_ENGINE_SYSTEM_TAG_PREFIX';
const PLATFORM = { billing_class: ['platform'] };

type Fresh = Awaited<ReturnType<typeof freshProjectAndAgent>>;

describe('cost_usd quotas by provider and organization', () => {
  let adminToken: string;
  let userToken: string;
  let ownerId: string;
  let stub: StubChatProvider;
  let previousPrefix: string | undefined;

  const admin = () => {
    return authenticatedTestClient(adminToken);
  };

  beforeAll(async () => {
    previousPrefix = process.env[PREFIX_ENV];
    process.env[PREFIX_ENV] = 'billing_';
    const setup = await setupProjectWithUsers({
      prefix: 'provquota',
      policyActions: ['quotas:*'],
      createNoPermUser: false,
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;
    ownerId = setup.userId;
    stub = await startStubChatProvider();
    const priceRes = await admin()
      .put('/api/v1/usage/prices')
      .send({
        prices: ['input_tokens', 'output_tokens'].map((component) => {
          return {
            provider: 'ollama',
            model: ADMIT_MODEL,
            component,
            unit: 'token',
            unit_price: 0,
            effective_from: '2020-01-01T00:00:00.000Z',
          };
        }),
      });
    expect(priceRes.status).toBe(200);
  });

  afterAll(async () => {
    await stub.close();
    if (previousPrefix === undefined) delete process.env[PREFIX_ENV];
    else process.env[PREFIX_ENV] = previousPrefix;
  });

  afterEach(() => {
    declareOrganizationQuotaRefusals({ refusals: {} });
  });

  const fresh = (name: string): Promise<Fresh> => {
    return freshProjectAndAgent({
      adminToken,
      name,
      baseUrl: stub.baseUrl,
      defaultModel: ADMIT_MODEL,
    });
  };

  const providerInternalId = async (publicId: string): Promise<number> => {
    const row = await db.AiProvider.findOne({ where: { publicId } });
    return (row as unknown as { id: number }).id;
  };

  const tagProvider = async (aiProviderId: string, value: string) => {
    const res = await admin()
      .put(`/api/v1/ai-providers/${aiProviderId}/system-tags`)
      .send({ billing_class: value });
    expect(res.status).toBe(200);
  };

  /** A second provider and agent in the project, optionally tagged. */
  const secondAgent = async (
    ctx: Fresh,
    tag?: string
  ): Promise<{ agentId: string; providerId: string }> => {
    const provider = await admin()
      .post('/api/v1/ai-providers')
      .send({
        project_id: ctx.projectPublicId,
        name: `${ctx.projectPublicId} second`,
        provider: 'ollama',
        default_model: ADMIT_MODEL,
        base_url: stub.baseUrl,
      });
    expect(provider.status).toBe(201);
    if (tag) await tagProvider(provider.body.id, tag);
    const agent = await admin()
      .post('/api/v1/agents')
      .send({
        project_id: ctx.projectPublicId,
        ai_provider_id: provider.body.id,
        name: `${ctx.projectPublicId} second agent`,
      });
    expect(agent.status).toBe(201);
    return { agentId: agent.body.id, providerId: provider.body.id };
  };

  const seedCost = async (args: {
    projectInternalId: number;
    providerPublicId: string;
    costUsd: string;
  }) => {
    await seedUsageEvent({
      projectInternalId: args.projectInternalId,
      aiProviderInternalId: await providerInternalId(args.providerPublicId),
      model: ADMIT_MODEL,
      costUsd: args.costUsd,
    });
  };

  const createOrganization = async (projects: string[]): Promise<string> => {
    const organization = await admin()
      .post('/api/v1/organizations')
      .send({ name: `Cost pool ${projects[0]}`, owner_id: ownerId });
    expect(organization.status).toBe(201);
    for (const project of projects) {
      const added = await admin().put(
        `/api/v1/organizations/${organization.body.id}/projects/${project}`
      );
      expect(added.status).toBe(204);
    }
    return organization.body.id;
  };

  const createQuota = (body: Record<string, unknown>, token = adminToken) => {
    return authenticatedTestClient(token)
      .post('/api/v1/quotas')
      .send({
        metric: 'cost_usd',
        window: 'calendar_month',
        limit: 5,
        ...body,
      });
  };

  const generate = (agentId: string) => {
    return admin()
      .post(`/api/v1/agents/${agentId}/generate?wait=true`)
      .send({ messages: [{ role: 'user', content: 'hello' }] });
  };

  const withCapture = async (
    action: () => Promise<void>
  ): Promise<NaturaliEngineEvent[]> => {
    const captured: NaturaliEngineEvent[] = [];
    const handler = (event: NaturaliEngineEvent) => {
      if (event.type === 'quotas.exceeded') captured.push(event);
    };
    eventBus.on('naturali-engine:event', handler);
    try {
      await action();
    } finally {
      eventBus.off('naturali-engine:event', handler);
    }
    return captured;
  };

  describe('POST /api/v1/quotas', () => {
    test('201: an ai_provider quota names its provider', async () => {
      const ctx = await fresh('prov-create');

      const res = await createQuota({
        project_id: ctx.projectPublicId,
        scope: 'ai_provider',
        scope_ref: ctx.aiProviderPublicId,
      });

      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        id: expect.any(String),
        project_id: ctx.projectPublicId,
        scope: 'ai_provider',
        scope_ref: ctx.aiProviderPublicId,
        metric: 'cost_usd',
        provider_system_tags: null,
        exclude_provider_system_tags: null,
      });
    });

    test('400: an ai_provider quota names a provider', async () => {
      const ctx = await fresh('prov-noref');
      const res = await createQuota({
        project_id: ctx.projectPublicId,
        scope: 'ai_provider',
      });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('400: an ai_provider scope_ref names a provider in the project', async () => {
      const ctx = await fresh('prov-badref');
      const other = await fresh('prov-badref-other');
      const res = await createQuota({
        project_id: ctx.projectPublicId,
        scope: 'ai_provider',
        scope_ref: other.aiProviderPublicId,
      });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('400: ai_provider caps cost_usd only', async () => {
      const ctx = await fresh('prov-tokens');
      const res = await createQuota({
        project_id: ctx.projectPublicId,
        scope: 'ai_provider',
        scope_ref: ctx.aiProviderPublicId,
        metric: 'tokens',
        limit: 100,
      });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('201: a project cost quota carries a provider selector', async () => {
      const ctx = await fresh('prov-selector');
      const res = await createQuota({
        project_id: ctx.projectPublicId,
        scope: 'project',
        exclude_provider_system_tags: PLATFORM,
      });
      expect(res.status).toBe(201);
      expect(res.body.exclude_provider_system_tags).toEqual(PLATFORM);
      expect(res.body.provider_system_tags).toBeNull();
    });

    test('201: a selector makes a second cap over the same window', async () => {
      const ctx = await fresh('prov-selector-twin');
      const all = await createQuota({
        project_id: ctx.projectPublicId,
        scope: 'project',
      });
      expect(all.status).toBe(201);
      const own = await createQuota({
        project_id: ctx.projectPublicId,
        scope: 'project',
        exclude_provider_system_tags: PLATFORM,
      });
      expect(own.status).toBe(201);
      const again = await createQuota({
        project_id: ctx.projectPublicId,
        scope: 'project',
        exclude_provider_system_tags: PLATFORM,
      });
      expect(again.status).toBe(409);
    });

    test('400: a selector applies to cost_usd only', async () => {
      const ctx = await fresh('prov-selector-tokens');
      const res = await createQuota({
        project_id: ctx.projectPublicId,
        scope: 'project',
        metric: 'tokens',
        limit: 100,
        provider_system_tags: PLATFORM,
      });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('400: a selector applies to project and organization scope only', async () => {
      const ctx = await fresh('prov-selector-agent');
      const res = await createQuota({
        project_id: ctx.projectPublicId,
        scope: 'agent',
        scope_ref: ctx.agentPublicId,
        provider_system_tags: PLATFORM,
      });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('400: a selector lists non-empty string values', async () => {
      const ctx = await fresh('prov-selector-shape');
      const res = await createQuota({
        project_id: ctx.projectPublicId,
        scope: 'project',
        provider_system_tags: { billing_class: [] },
      });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('201: an organization cost quota with a selector and monitor mode', async () => {
      const ctx = await fresh('prov-org-create');
      const organizationId = await createOrganization([ctx.projectPublicId]);
      const res = await createQuota({
        scope: 'organization',
        scope_ref: organizationId,
        mode: 'monitor',
        exclude_provider_system_tags: PLATFORM,
      });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        project_id: null,
        scope: 'organization',
        scope_ref: organizationId,
        metric: 'cost_usd',
        mode: 'monitor',
        on_unpriced: 'block',
        exclude_provider_system_tags: PLATFORM,
      });
    });

    test('403: a project credential writes no organization cost quota', async () => {
      const ctx = await fresh('prov-org-403');
      const organizationId = await createOrganization([ctx.projectPublicId]);
      const res = await createQuota(
        { scope: 'organization', scope_ref: organizationId },
        userToken
      );
      expect(res.status).toBe(403);
    });

    test('401: no credential', async () => {
      const res = await authenticatedTestClient('')
        .post('/api/v1/quotas')
        .send({ scope: 'ai_provider', metric: 'cost_usd' });
      expect(res.status).toBe(401);
    });
  });

  describe('enforcement at the model call', () => {
    test('an ai_provider quota refuses its provider and admits another', async () => {
      const ctx = await fresh('prov-enforce');
      const second = await secondAgent(ctx);
      await seedCost({
        projectInternalId: ctx.projectInternalId,
        providerPublicId: ctx.aiProviderPublicId,
        costUsd: '5',
      });
      const quota = await createQuota({
        project_id: ctx.projectPublicId,
        scope: 'ai_provider',
        scope_ref: ctx.aiProviderPublicId,
      });
      expect(quota.status).toBe(201);

      const refused = await generate(ctx.agentPublicId);
      expect(refused.status).toBe(429);
      expect(refused.body.error.code).toBe('QUOTA_EXCEEDED');
      expect(refused.body.error.meta).toMatchObject({
        quota_id: quota.body.id,
        metric: 'cost_usd',
        limit: 5,
        used: 5,
      });

      expect((await generate(second.agentId)).status).toBe(200);
    });

    test("an ai_provider quota counts only its provider's spend", async () => {
      const ctx = await fresh('prov-enforce-other');
      const second = await secondAgent(ctx);
      await seedCost({
        projectInternalId: ctx.projectInternalId,
        providerPublicId: second.providerId,
        costUsd: '9',
      });
      expect(
        (
          await createQuota({
            project_id: ctx.projectPublicId,
            scope: 'ai_provider',
            scope_ref: ctx.aiProviderPublicId,
          })
        ).status
      ).toBe(201);

      expect((await generate(ctx.agentPublicId)).status).toBe(200);
    });

    test('a selector excluding platform counts and refuses only the other providers', async () => {
      const ctx = await fresh('prov-exclude');
      const platform = await secondAgent(ctx, 'platform');
      await seedCost({
        projectInternalId: ctx.projectInternalId,
        providerPublicId: platform.providerId,
        costUsd: '9',
      });
      const quota = await createQuota({
        project_id: ctx.projectPublicId,
        scope: 'project',
        exclude_provider_system_tags: PLATFORM,
      });
      expect(quota.status).toBe(201);
      expect((await generate(ctx.agentPublicId)).status).toBe(200);

      await seedCost({
        projectInternalId: ctx.projectInternalId,
        providerPublicId: ctx.aiProviderPublicId,
        costUsd: '5',
      });
      const refused = await generate(ctx.agentPublicId);
      expect(refused.status).toBe(429);
      expect(refused.body.error.meta.quota_id).toBe(quota.body.id);
      expect((await generate(platform.agentId)).status).toBe(200);
    });

    test('a selector listing a tag counts only providers carrying it', async () => {
      const ctx = await fresh('prov-include');
      const platform = await secondAgent(ctx, 'platform');
      await seedCost({
        projectInternalId: ctx.projectInternalId,
        providerPublicId: platform.providerId,
        costUsd: '5',
      });
      expect(
        (
          await createQuota({
            project_id: ctx.projectPublicId,
            scope: 'project',
            provider_system_tags: PLATFORM,
          })
        ).status
      ).toBe(201);

      expect((await generate(ctx.agentPublicId)).status).toBe(200);
      expect((await generate(platform.agentId)).status).toBe(429);
    });

    test('a chat completion on the capped provider is refused', async () => {
      const ctx = await fresh('prov-chat');
      await seedCost({
        projectInternalId: ctx.projectInternalId,
        providerPublicId: ctx.aiProviderPublicId,
        costUsd: '5',
      });
      expect(
        (
          await createQuota({
            project_id: ctx.projectPublicId,
            scope: 'ai_provider',
            scope_ref: ctx.aiProviderPublicId,
          })
        ).status
      ).toBe(201);

      const res = await admin()
        .post('/api/v1/chat/completions')
        .send({
          ai_provider_id: ctx.aiProviderPublicId,
          messages: [{ role: 'user', content: 'hello' }],
        });
      expect(res.status).toBe(429);
      expect(res.body.error.code).toBe('QUOTA_EXCEEDED');
    });

    test('an unpriced blackout on the capped provider is refused', async () => {
      const ctx = await fresh('prov-unpriced');
      for (let i = 0; i < 3; i += 1) {
        await seedUsageEvent({
          projectInternalId: ctx.projectInternalId,
          aiProviderInternalId: await providerInternalId(
            ctx.aiProviderPublicId
          ),
          model: 'quota-provider-unpriced',
          tokens: { input: 10 },
          costUsd: null,
        });
      }
      expect(
        (
          await createQuota({
            project_id: ctx.projectPublicId,
            scope: 'ai_provider',
            scope_ref: ctx.aiProviderPublicId,
          })
        ).status
      ).toBe(201);

      const res = await generate(ctx.agentPublicId);
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('QUOTA_UNENFORCEABLE');
    });
  });

  describe('organization cost quotas', () => {
    test('sum every project of the organization, unregistered 429 naming no quota', async () => {
      const ctx = await fresh('prov-org');
      const other = await fresh('prov-org-other');
      const organizationId = await createOrganization([
        ctx.projectPublicId,
        other.projectPublicId,
      ]);
      await seedCost({
        projectInternalId: other.projectInternalId,
        providerPublicId: other.aiProviderPublicId,
        costUsd: '5',
      });
      expect(
        (
          await createQuota({
            scope: 'organization',
            scope_ref: organizationId,
          })
        ).status
      ).toBe(201);

      const res = await generate(ctx.agentPublicId);
      expect(res.status).toBe(429);
      expect(res.body.error.code).toBe('QUOTA_EXCEEDED');
      expect(res.body.error.meta).toMatchObject({
        metric: 'cost_usd',
        limit: 5,
        used: 5,
      });
      expect(res.body.error.meta.quota_id).toBeUndefined();
    });

    test('a breach is the registered refusal', async () => {
      const ctx = await fresh('prov-org-registered');
      const organizationId = await createOrganization([ctx.projectPublicId]);
      await seedCost({
        projectInternalId: ctx.projectInternalId,
        providerPublicId: ctx.aiProviderPublicId,
        costUsd: '6',
      });
      declareOrganizationQuotaRefusals({
        refusals: {
          cost_usd: {
            code: 'PROVIDER_SPENDING_CAP_REACHED',
            status: 403,
            hint: 'Raise the cap.',
            meta: { spending_cap: 'own_providers' },
          },
        },
      });
      expect(
        (
          await createQuota({
            scope: 'organization',
            scope_ref: organizationId,
            exclude_provider_system_tags: PLATFORM,
          })
        ).status
      ).toBe(201);

      const res = await generate(ctx.agentPublicId);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('PROVIDER_SPENDING_CAP_REACHED');
      expect(res.body.error.meta).toMatchObject({
        spending_cap: 'own_providers',
        metric: 'cost_usd',
        limit: 5,
        used: 6,
      });
    });

    test('with a selector excluding platform, a platform provider still runs', async () => {
      const ctx = await fresh('prov-org-platform');
      const platform = await secondAgent(ctx, 'platform');
      const organizationId = await createOrganization([ctx.projectPublicId]);
      await seedCost({
        projectInternalId: ctx.projectInternalId,
        providerPublicId: ctx.aiProviderPublicId,
        costUsd: '5',
      });
      expect(
        (
          await createQuota({
            scope: 'organization',
            scope_ref: organizationId,
            exclude_provider_system_tags: PLATFORM,
          })
        ).status
      ).toBe(201);

      expect((await generate(ctx.agentPublicId)).status).toBe(429);
      expect((await generate(platform.agentId)).status).toBe(200);
    });

    test('monitor fires quotas.exceeded in the crossing project and admits', async () => {
      const ctx = await fresh('prov-org-monitor');
      const organizationId = await createOrganization([ctx.projectPublicId]);
      await seedCost({
        projectInternalId: ctx.projectInternalId,
        providerPublicId: ctx.aiProviderPublicId,
        costUsd: '5',
      });
      const quota = await createQuota({
        scope: 'organization',
        scope_ref: organizationId,
        mode: 'monitor',
      });
      expect(quota.status).toBe(201);

      const captured = await withCapture(async () => {
        expect((await generate(ctx.agentPublicId)).status).toBe(200);
      });
      expect(captured).toHaveLength(1);
      expect(captured[0].projectId).toBe(ctx.projectInternalId);
      expect(captured[0].data).toMatchObject({ id: quota.body.id });
    });
  });

  describe('GET /api/v1/quotas/{quota_id} — current_usage', () => {
    const read = (quotaId: string) => {
      return admin().get(`/api/v1/quotas/${quotaId}`);
    };

    test('an organization quota excluding platform reports the other providers across its projects', async () => {
      const ctx = await fresh('prov-usage-org');
      const other = await fresh('prov-usage-org-other');
      const platform = await secondAgent(ctx, 'platform');
      const organizationId = await createOrganization([
        ctx.projectPublicId,
        other.projectPublicId,
      ]);
      await seedCost({
        projectInternalId: ctx.projectInternalId,
        providerPublicId: ctx.aiProviderPublicId,
        costUsd: '1.25',
      });
      await seedCost({
        projectInternalId: other.projectInternalId,
        providerPublicId: other.aiProviderPublicId,
        costUsd: '2',
      });
      await seedCost({
        projectInternalId: ctx.projectInternalId,
        providerPublicId: platform.providerId,
        costUsd: '7',
      });
      const quota = await createQuota({
        scope: 'organization',
        scope_ref: organizationId,
        limit: 100,
        exclude_provider_system_tags: PLATFORM,
      });
      expect(quota.status).toBe(201);

      const res = await read(quota.body.id);
      expect(res.status).toBe(200);
      expect(res.body.current_usage).toMatchObject({ count: 3.25 });
      expect(res.body.current_usage.window_key).toBeDefined();
      expect(res.body.current_usage.resets_at).toBeDefined();
    });

    test("an ai_provider quota reports only its provider's spend", async () => {
      const ctx = await fresh('prov-usage-provider');
      const second = await secondAgent(ctx);
      await seedCost({
        projectInternalId: ctx.projectInternalId,
        providerPublicId: ctx.aiProviderPublicId,
        costUsd: '0.5',
      });
      await seedCost({
        projectInternalId: ctx.projectInternalId,
        providerPublicId: second.providerId,
        costUsd: '4',
      });
      const quota = await createQuota({
        project_id: ctx.projectPublicId,
        scope: 'ai_provider',
        scope_ref: ctx.aiProviderPublicId,
      });
      expect(quota.status).toBe(201);

      const res = await read(quota.body.id);
      expect(res.status).toBe(200);
      expect(res.body.current_usage).toMatchObject({ count: 0.5 });
    });

    test('an actor quota without a scope_ref reports none', async () => {
      const ctx = await fresh('prov-usage-actor');
      const quota = await createQuota({
        project_id: ctx.projectPublicId,
        scope: 'actor',
      });
      expect(quota.status).toBe(201);

      const res = await read(quota.body.id);
      expect(res.status).toBe(200);
      expect(res.body.current_usage).toBeNull();
    });

    test('401: no credential', async () => {
      const ctx = await fresh('prov-usage-401');
      const quota = await createQuota({
        project_id: ctx.projectPublicId,
        scope: 'project',
      });
      expect(quota.status).toBe(201);
      const res = await testClient.get(`/api/v1/quotas/${quota.body.id}`);
      expect(res.status).toBe(401);
    });
  });

  describe('PUT /api/v1/formations/{formation_id} — a quota selector', () => {
    const quotaTemplate = (properties: Record<string, unknown>) => {
      return {
        resources: {
          Cap: {
            type: 'quota',
            properties: {
              scope: 'project',
              metric: 'cost_usd',
              window: 'calendar_month',
              limit: 5,
              ...properties,
            },
          },
        },
      };
    };

    const deployed = async (name: string) => {
      const ctx = await fresh(name);
      const create = await admin()
        .post('/api/v1/formations')
        .send({
          project_id: ctx.projectPublicId,
          name,
          template: quotaTemplate({ exclude_provider_system_tags: PLATFORM }),
        });
      expect(create.status).toBe(201);
      expect(create.body.status).toBe('active');
      return {
        formationId: create.body.id as string,
        quotaId: create.body.resources[0].physical_resource_id as string,
      };
    };

    const update = (
      formationId: string,
      properties: Record<string, unknown>
    ) => {
      return admin()
        .put(`/api/v1/formations/${formationId}`)
        .send({ template: quotaTemplate(properties) });
    };

    test('restating the selector applies the new limit', async () => {
      const { formationId, quotaId } = await deployed('prov-fm-restate');

      const res = await update(formationId, {
        exclude_provider_system_tags: PLATFORM,
        limit: 9,
      });

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('active');
      const after = await admin().get(`/api/v1/quotas/${quotaId}`);
      expect(after.body.limit).toBe(9);
      expect(after.body.exclude_provider_system_tags).toEqual(PLATFORM);
    });

    test.each([
      ['a changed selector', { billing_class: ['other'] }],
      ['a cleared selector', null],
    ])('fails on %s, leaving the quota untouched', async (_case, selector) => {
      const { formationId, quotaId } = await deployed(
        `prov-fm-${selector === null ? 'clear' : 'change'}`
      );

      const res = await update(formationId, {
        exclude_provider_system_tags: selector,
        limit: 9,
      });

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('failed');
      expect(res.body.error).toMatchObject({
        code: 'VALIDATION_FAILED',
        message: expect.stringContaining(
          'exclude_provider_system_tags is immutable'
        ),
      });
      const after = await admin().get(`/api/v1/quotas/${quotaId}`);
      expect(after.body.limit).toBe(5);
      expect(after.body.exclude_provider_system_tags).toEqual(PLATFORM);
    });
  });
});
