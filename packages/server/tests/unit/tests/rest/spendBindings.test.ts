import { declareOrganizationQuotaRefusals } from 'src/errors';
import { eventBus, type NaturaliEngineEvent } from 'src/lib/eventBus';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { ledgerClient } from '../../fixtures/ledgers';
import { pollUntil } from '../../fixtures/poll';
import { freshProjectAndAgent } from '../../fixtures/quotaSeed';
import {
  startStubChatProvider,
  type StubChatProvider,
  stubCompletion,
} from '../../fixtures/stubChatProvider';
import { authenticatedTestClient, testClient } from '../../testClient';

/**
 * A spend binding charges an organization's priced model spend to a ledger
 * account and refuses new spend that account cannot pay. The stub provider
 * reports one input and one output token, each priced at 0.25 USD, so every
 * generation costs 0.50.
 */

const MODEL = 'spend-binding-model';
const PREFIX_ENV = 'NATURALI_ENGINE_SYSTEM_TAG_PREFIX';

type Tenant = {
  organizationId: string;
  projectId: string;
  agentId: string;
  aiProviderId: string;
};

describe('spend bindings', () => {
  let adminToken: string;
  let userToken: string;
  let ownerId: string;
  let billingProjectId: string;
  let stub: StubChatProvider;
  let seq = 0;
  let previousPrefix: string | undefined;

  const admin = () => {
    return authenticatedTestClient(adminToken);
  };

  beforeAll(async () => {
    previousPrefix = process.env[PREFIX_ENV];
    process.env[PREFIX_ENV] = 'billing_';
    const setup = await setupProjectWithUsers({
      prefix: 'spendbind',
      policyActions: [],
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;
    ownerId = setup.userId;
    billingProjectId = setup.projectId;
    stub = await startStubChatProvider();
    const prices = await admin()
      .put('/api/v1/usage/prices')
      .send({
        prices: ['input_tokens', 'output_tokens'].map((component) => {
          return {
            provider: 'ollama',
            model: MODEL,
            component,
            unit: 'token',
            unit_price: 0.25,
            effective_from: '2020-01-01T00:00:00.000Z',
          };
        }),
      });
    expect(prices.status).toBe(200);
  }, 60_000);

  afterAll(async () => {
    await stub.close();
    if (previousPrefix === undefined) delete process.env[PREFIX_ENV];
    else process.env[PREFIX_ENV] = previousPrefix;
  });

  afterEach(() => {
    declareOrganizationQuotaRefusals({ refusals: {} });
  });

  const tenant = async (args?: { baseUrl?: string }): Promise<Tenant> => {
    seq += 1;
    const fresh = await freshProjectAndAgent({
      adminToken,
      name: `spendbind-tenant-${seq}`,
      baseUrl: args?.baseUrl ?? stub.baseUrl,
      defaultModel: MODEL,
    });
    const organization = await admin()
      .post('/api/v1/organizations')
      .send({ name: `Spend binding ${seq}`, owner_id: ownerId });
    expect(organization.status).toBe(201);
    const added = await admin().put(
      `/api/v1/organizations/${organization.body.id}/projects/${fresh.projectPublicId}`
    );
    expect(added.status).toBe(204);
    return {
      organizationId: organization.body.id,
      projectId: fresh.projectPublicId,
      agentId: fresh.agentPublicId,
      aiProviderId: fresh.aiProviderPublicId,
    };
  };

  /** A USD ledger: `source` issues credit, `wallet` (floor 0) holds `funds`, `revenue` takes charges. */
  const wallet = async (funds: string) => {
    const ledgers = ledgerClient({
      token: adminToken,
      projectId: billingProjectId,
    });
    const ledger = await ledgers.createLedger({ unit: 'USD', scale: 2 });
    await ledgers.account(ledger.id, 'source', { min_balance: null });
    await ledgers.account(ledger.id, 'revenue', { min_balance: null });
    await ledgers.account(ledger.id, 'wallet');
    if (funds !== '0.00') {
      const res = await ledgers.transfer(ledger.id, {
        from: 'source',
        to: 'wallet',
        amount: funds,
      });
      expect(res.status).toBe(201);
    }
    return { ledger, ledgers };
  };

  const bindingBody = (args: {
    ledgerId: string;
    organizationId: string;
    extra?: Record<string, unknown>;
  }) => {
    return {
      payer: { ledger_id: args.ledgerId, key: 'wallet' },
      pays_for: { type: 'organization', id: args.organizationId },
      to: 'revenue',
      ...args.extra,
    };
  };

  const bind = async (args: {
    ledgerId: string;
    organizationId: string;
    extra?: Record<string, unknown>;
  }) => {
    const res = await admin()
      .post('/api/v1/spend-bindings')
      .send(bindingBody(args));
    expect(res.status).toBe(201);
    return res.body as { id: string };
  };

  const generate = (agentId: string) => {
    return admin()
      .post(`/api/v1/agents/${agentId}/generate?wait=true`)
      .send({ messages: [{ role: 'user', content: 'hello' }] });
  };

  const balanceOf = async (
    ledgers: ReturnType<typeof ledgerClient>,
    ledgerId: string
  ): Promise<string> => {
    const res = await ledgers.getAccount(ledgerId, 'wallet');
    return res.body.balance;
  };

  const capture = async (
    action: () => Promise<void>
  ): Promise<NaturaliEngineEvent[]> => {
    const captured: NaturaliEngineEvent[] = [];
    const handler = (event: NaturaliEngineEvent) => {
      if (event.type.startsWith('spend_bindings.')) captured.push(event);
    };
    eventBus.on('naturali-engine:event', handler);
    try {
      await action();
    } finally {
      eventBus.off('naturali-engine:event', handler);
    }
    return captured;
  };

  describe('POST /api/v1/spend-bindings', () => {
    test('creates a binding', async () => {
      const t = await tenant();
      const { ledger } = await wallet('1.00');
      const res = await admin()
        .post('/api/v1/spend-bindings')
        .send(
          bindingBody({
            ledgerId: ledger.id,
            organizationId: t.organizationId,
            extra: {
              charges: {
                provider_system_tags: { billing_class: ['platform'] },
              },
              low_balance: '0.50',
            },
          })
        );
      expect(res.status).toBe(201);
      expect(res.body).toEqual({
        id: expect.stringMatching(/^spb_/),
        srn: expect.stringMatching(
          /^srn:project\/proj_.*\/spend_binding\/spb_/
        ),
        project_id: billingProjectId,
        payer: { ledger_id: ledger.id, key: 'wallet' },
        pays_for: { type: 'organization', id: t.organizationId },
        to: 'revenue',
        charges: {
          provider_system_tags: { billing_class: ['platform'] },
          embeddings: true,
        },
        refuse_at: 'at_floor',
        low_balance: '0.50',
        monthly_limit: null,
        monthly_limit_mode: 'enforce',
        monthly_charged: '0.00',
        description: null,
        created_at: expect.any(String),
        updated_at: expect.any(String),
      });
    });

    test('401 without a credential', async () => {
      const res = await testClient.post('/api/v1/spend-bindings').send({});
      expect(res.status).toBe(401);
    });

    test('403 for a restricted credential', async () => {
      const t = await tenant();
      const { ledger } = await wallet('1.00');
      const res = await authenticatedTestClient(userToken)
        .post('/api/v1/spend-bindings')
        .send(
          bindingBody({ ledgerId: ledger.id, organizationId: t.organizationId })
        );
      expect(res.status).toBe(403);
    });

    test('400 for a ledger whose unit is not USD', async () => {
      const t = await tenant();
      const ledgers = ledgerClient({
        token: adminToken,
        projectId: billingProjectId,
      });
      const ledger = await ledgers.createLedger({ unit: 'BRL' });
      await ledgers.account(ledger.id, 'wallet');
      await ledgers.account(ledger.id, 'revenue');
      const res = await admin()
        .post('/api/v1/spend-bindings')
        .send(
          bindingBody({ ledgerId: ledger.id, organizationId: t.organizationId })
        );
      expect(res.status).toBe(400);
      expect(res.body.error.meta).toMatchObject({ field: 'payer.ledger_id' });
    });

    test('400 for a payer account the ledger does not hold', async () => {
      const t = await tenant();
      const { ledger } = await wallet('1.00');
      const res = await admin()
        .post('/api/v1/spend-bindings')
        .send({
          ...bindingBody({
            ledgerId: ledger.id,
            organizationId: t.organizationId,
          }),
          payer: { ledger_id: ledger.id, key: 'missing' },
        });
      expect(res.status).toBe(400);
      expect(res.body.error.meta).toMatchObject({ field: 'payer.key' });
    });

    test('409 for a second binding of one organization', async () => {
      const t = await tenant();
      const { ledger } = await wallet('1.00');
      await bind({ ledgerId: ledger.id, organizationId: t.organizationId });
      const res = await admin()
        .post('/api/v1/spend-bindings')
        .send(
          bindingBody({ ledgerId: ledger.id, organizationId: t.organizationId })
        );
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('SPEND_BINDING_CONFLICT');
    });
  });

  describe('GET, PATCH and DELETE /api/v1/spend-bindings/{spend_binding_id}', () => {
    test('reads, lists, updates and deletes a binding', async () => {
      const t = await tenant();
      const { ledger } = await wallet('1.00');
      const binding = await bind({
        ledgerId: ledger.id,
        organizationId: t.organizationId,
      });

      const read = await admin().get(`/api/v1/spend-bindings/${binding.id}`);
      expect(read.status).toBe(200);
      expect(read.body.id).toBe(binding.id);

      const listed = await admin().get(
        `/api/v1/spend-bindings?organization_id=${t.organizationId}`
      );
      expect(listed.status).toBe(200);
      expect(
        listed.body.data.map((item: { id: string }) => {
          return item.id;
        })
      ).toEqual([binding.id]);

      const updated = await admin()
        .patch(`/api/v1/spend-bindings/${binding.id}`)
        .send({
          refuse_at: 'below_floor',
          low_balance: null,
          charges: { embeddings: false },
        });
      expect(updated.status).toBe(200);
      expect(updated.body).toMatchObject({
        refuse_at: 'below_floor',
        low_balance: null,
        charges: { provider_system_tags: {}, embeddings: false },
      });

      const deleted = await admin().delete(
        `/api/v1/spend-bindings/${binding.id}`
      );
      expect(deleted.status).toBe(204);
      const gone = await admin().get(`/api/v1/spend-bindings/${binding.id}`);
      expect(gone.status).toBe(404);
    });

    test('403 for a restricted credential', async () => {
      const res = await authenticatedTestClient(userToken).get(
        '/api/v1/spend-bindings/spb_missing'
      );
      expect(res.status).toBe(403);
    });

    test('400 for an unknown refuse_at', async () => {
      const t = await tenant();
      const { ledger } = await wallet('1.00');
      const binding = await bind({
        ledgerId: ledger.id,
        organizationId: t.organizationId,
      });
      const res = await admin()
        .patch(`/api/v1/spend-bindings/${binding.id}`)
        .send({ refuse_at: 'never' });
      expect(res.status).toBe(400);
    });
  });

  describe('charging and refusing spend', () => {
    test('a generation is charged to the payer with its usage event as external_ref', async () => {
      const t = await tenant();
      const { ledger, ledgers } = await wallet('2.00');
      await bind({ ledgerId: ledger.id, organizationId: t.organizationId });

      const res = await generate(t.agentId);
      expect(res.status).toBe(200);

      expect(await balanceOf(ledgers, ledger.id)).toBe('1.50');
      const entries = await ledgers
        .api()
        .get(`/api/v1/ledgers/${ledger.id}/accounts/wallet/entries`);
      const [charge] = entries.body.data;
      expect(charge).toMatchObject({
        direction: 'debit',
        amount: '0.50',
        counterparty: 'revenue',
        external_ref: expect.stringMatching(/^ue_/),
        metadata: {
          project_id: t.projectId,
          provider_id: t.aiProviderId,
          usage_event_id: charge.external_ref,
        },
      });
    });

    test('a project outside any bound organization is not charged', async () => {
      const t = await tenant();
      const { ledger, ledgers } = await wallet('2.00');
      await bind({ ledgerId: ledger.id, organizationId: t.organizationId });
      const other = await freshProjectAndAgent({
        adminToken,
        name: `spendbind-unbound-${seq}`,
        baseUrl: stub.baseUrl,
        defaultModel: MODEL,
      });

      const res = await generate(other.agentPublicId);
      expect(res.status).toBe(200);
      expect(await balanceOf(ledgers, ledger.id)).toBe('2.00');
    });

    test('a provider the binding does not list is not charged', async () => {
      const t = await tenant();
      const { ledger, ledgers } = await wallet('2.00');
      await bind({
        ledgerId: ledger.id,
        organizationId: t.organizationId,
        extra: {
          charges: { provider_system_tags: { billing_class: ['platform'] } },
        },
      });

      expect((await generate(t.agentId)).status).toBe(200);
      expect(await balanceOf(ledgers, ledger.id)).toBe('2.00');

      const tagged = await admin()
        .put(`/api/v1/ai-providers/${t.aiProviderId}/system-tags`)
        .send({ billing_class: 'tenant' });
      expect(tagged.status).toBe(200);

      expect((await generate(t.agentId)).status).toBe(200);
      expect(await balanceOf(ledgers, ledger.id)).toBe('2.00');

      await admin()
        .put(`/api/v1/ai-providers/${t.aiProviderId}/system-tags`)
        .send({ billing_class: 'platform' });
      expect((await generate(t.agentId)).status).toBe(200);
      expect(await balanceOf(ledgers, ledger.id)).toBe('1.50');
    });

    test('at_floor refuses new spend once the payer is at its floor', async () => {
      const t = await tenant();
      const { ledger } = await wallet('0.00');
      await bind({ ledgerId: ledger.id, organizationId: t.organizationId });

      let res: Awaited<ReturnType<typeof generate>> | undefined;
      const events = await capture(async () => {
        res = await generate(t.agentId);
      });
      expect(res?.status).toBe(402);
      expect(res?.body.error.code).toBe('SPEND_UNPAYABLE');
      expect(res?.body.error.meta).toMatchObject({
        balance: '0.00',
        min_balance: '0.00',
      });
      expect(
        events.map((event) => {
          return event.type;
        })
      ).toEqual(['spend_bindings.refused']);
    });

    test('below_floor admits spend at the floor and charges below it', async () => {
      const t = await tenant();
      const { ledger, ledgers } = await wallet('0.00');
      await bind({
        ledgerId: ledger.id,
        organizationId: t.organizationId,
        extra: { refuse_at: 'below_floor' },
      });

      expect((await generate(t.agentId)).status).toBe(200);
      expect(await balanceOf(ledgers, ledger.id)).toBe('-0.50');
      // The flag records what a caller asked; a charge asked nothing.
      const entries = await ledgers
        .api()
        .get(`/api/v1/ledgers/${ledger.id}/accounts/wallet/entries`);
      const charge = await ledgers
        .api()
        .get(
          `/api/v1/ledgers/${ledger.id}/transfers/${entries.body.data[0].transfer_id}`
        );
      expect(charge.status).toBe(200);
      expect(charge.body.allow_below_min_balance).toBe(false);

      const refused = await generate(t.agentId);
      expect(refused.status).toBe(402);
    });

    test('a frozen payer refuses new spend', async () => {
      const t = await tenant();
      const { ledger, ledgers } = await wallet('2.00');
      await bind({ ledgerId: ledger.id, organizationId: t.organizationId });
      await ledgers.putAccount(ledger.id, 'wallet', { status: 'frozen' });

      const res = await generate(t.agentId);
      expect(res.status).toBe(402);
      expect(res.body.error.code).toBe('SPEND_UNPAYABLE');
    });

    test('a payer frozen while a generation runs leaves the generation and its usage, uncharged', async () => {
      const { ledger, ledgers } = await wallet('2.00');
      const freezing = await startStubChatProvider({
        reply: async (request) => {
          await ledgers.putAccount(ledger.id, 'wallet', { status: 'frozen' });
          return stubCompletion({ model: request.model });
        },
      });
      try {
        const t = await tenant({ baseUrl: freezing.baseUrl });
        await bind({ ledgerId: ledger.id, organizationId: t.organizationId });

        const res = await generate(t.agentId);
        expect(res.status).toBe(200);
        expect(await balanceOf(ledgers, ledger.id)).toBe('2.00');
        expect((await generate(t.agentId)).status).toBe(402);
      } finally {
        await freezing.close();
      }
    });

    test('an unbounded payer is charged and never refused', async () => {
      const t = await tenant();
      const { ledger, ledgers } = await wallet('0.00');
      await ledgers.account(ledger.id, 'open', { min_balance: null });
      await bind({
        ledgerId: ledger.id,
        organizationId: t.organizationId,
        extra: { payer: { ledger_id: ledger.id, key: 'open' } },
      });

      expect((await generate(t.agentId)).status).toBe(200);
      expect((await generate(t.agentId)).status).toBe(200);
      const open = await ledgers.getAccount(ledger.id, 'open');
      expect(open.body.balance).toBe('-1.00');
    });

    test('a completion no agent runs is refused at the floor', async () => {
      const t = await tenant();
      const { ledger } = await wallet('0.00');
      await bind({ ledgerId: ledger.id, organizationId: t.organizationId });

      const res = await admin()
        .post('/api/v1/chat/completions')
        .send({
          ai_provider_id: t.aiProviderId,
          messages: [{ role: 'user', content: 'hello' }],
        });
      expect(res.status).toBe(402);
      expect(res.body.error.code).toBe('SPEND_UNPAYABLE');
    });

    describe('at the floor, only what the binding charges is refused', () => {
      const PLATFORM = { billing_class: ['platform'] };

      const atFloor = async (charges: Record<string, unknown>) => {
        const t = await tenant();
        const { ledger } = await wallet('0.00');
        await bind({
          ledgerId: ledger.id,
          organizationId: t.organizationId,
          extra: { charges },
        });
        return t;
      };

      const tag = async (aiProviderId: string, value: string) => {
        const res = await admin()
          .put(`/api/v1/ai-providers/${aiProviderId}/system-tags`)
          .send({ billing_class: value });
        expect(res.status).toBe(200);
      };

      test('a generation on a provider the binding does not charge runs', async () => {
        const t = await atFloor({ provider_system_tags: PLATFORM });

        expect((await generate(t.agentId)).status).toBe(200);

        await tag(t.aiProviderId, 'platform');
        const refused = await generate(t.agentId);
        expect(refused.status).toBe(402);
        expect(refused.body.error.code).toBe('SPEND_UNPAYABLE');
      });

      test('a completion on a provider the binding does not charge runs', async () => {
        const t = await atFloor({ provider_system_tags: PLATFORM });

        const res = await admin()
          .post('/api/v1/chat/completions')
          .send({
            ai_provider_id: t.aiProviderId,
            messages: [{ role: 'user', content: 'hello' }],
          });
        expect(res.status).toBe(200);
      });

      test('a route with any charged target is refused', async () => {
        const t = await atFloor({ provider_system_tags: PLATFORM });
        const charged = await admin()
          .post('/api/v1/ai-providers')
          .send({
            project_id: t.projectId,
            name: `spendbind-charged-${seq}`,
            provider: 'ollama',
            default_model: MODEL,
            base_url: stub.baseUrl,
          });
        expect(charged.status).toBe(201);
        await tag(charged.body.id, 'platform');
        const route = await admin()
          .post('/api/v1/model-routes')
          .send({
            project_id: t.projectId,
            name: `spendbind-route-${seq}`,
            targets: [
              { ai_provider_id: t.aiProviderId, model: MODEL },
              { ai_provider_id: charged.body.id, model: MODEL },
            ],
          });
        expect(route.status).toBe(201);
        const routed = await admin()
          .patch(`/api/v1/agents/${t.agentId}`)
          .send({ ai_provider_id: null, model_route_id: route.body.id });
        expect(routed.status).toBe(200);

        const res = await generate(t.agentId);
        expect(res.status).toBe(402);
        expect(res.body.error.code).toBe('SPEND_UNPAYABLE');
      });

      test('a tool call that runs no model runs', async () => {
        const t = await atFloor({});
        const tool = await admin()
          .post('/api/v1/tools')
          .send({
            project_id: t.projectId,
            name: `spendbind-get-agent-${seq}`,
            type: 'builtin',
            actions: ['get-agent'],
          });
        expect(tool.status).toBe(201);

        const res = await admin()
          .post(`/api/v1/tools/${tool.body.id}/call`)
          .send({ action: 'get-agent', input: { agent_id: t.agentId } });
        expect(res.status).toBe(200);
      });

      test('a knowledge search is charged its query embedding, never refused', async () => {
        const t = await atFloor({ embeddings: true });

        const res = await admin()
          .post('/api/v1/knowledge/search')
          .send({ project_id: t.projectId, query: 'hello world' });
        expect(res.status).toBe(200);
      });

      test.each([
        [true, 402],
        [false, 200],
      ])(
        'an embedding with charges.embeddings %s answers %d',
        async (embeddings, status) => {
          const t = await atFloor({
            provider_system_tags: PLATFORM,
            embeddings,
          });

          const res = await admin()
            .post('/api/v1/embeddings')
            .send({ project_id: t.projectId, input: 'hello world' });
          expect(res.status).toBe(status);
        }
      );
    });

    test('the refusal is the code, status and hint the deployment registers', async () => {
      declareOrganizationQuotaRefusals({
        refusals: {
          wallet: {
            code: 'INSUFFICIENT_CREDIT',
            status: 402,
            hint: 'Add credit to your account.',
            meta: { resource: 'credit' },
          },
        },
      });
      const t = await tenant();
      const { ledger } = await wallet('0.00');
      await bind({ ledgerId: ledger.id, organizationId: t.organizationId });

      const res = await generate(t.agentId);
      expect(res.status).toBe(402);
      expect(res.body.error.code).toBe('INSUFFICIENT_CREDIT');
      expect(res.body.error.hint).toBe('Add credit to your account.');
      expect(res.body.error.meta).toMatchObject({
        resource: 'credit',
        balance: '0.00',
      });
    });

    test('a charge crossing low_balance and the floor fires both events', async () => {
      const t = await tenant();
      const { ledger } = await wallet('0.50');
      await bind({
        ledgerId: ledger.id,
        organizationId: t.organizationId,
        extra: { low_balance: '0.25' },
      });

      const events: NaturaliEngineEvent[] = [];
      const handler = (event: NaturaliEngineEvent) => {
        if (event.type.startsWith('spend_bindings.')) events.push(event);
      };
      eventBus.on('naturali-engine:event', handler);
      try {
        expect((await generate(t.agentId)).status).toBe(200);
        await pollUntil({
          read: () => {
            return events.length;
          },
          done: (count) => {
            return count >= 2;
          },
        });
      } finally {
        eventBus.off('naturali-engine:event', handler);
      }
      expect(
        events.map((event) => {
          return event.type;
        })
      ).toEqual([
        'spend_bindings.balance_low',
        'spend_bindings.balance_depleted',
      ]);
    });
  });

  describe('PUT /api/v1/ai-providers/{ai_provider_id}/system-tags', () => {
    test('answers the bag and the provider carries it', async () => {
      const t = await tenant();
      const res = await admin()
        .put(`/api/v1/ai-providers/${t.aiProviderId}/system-tags`)
        .send({ billing_class: 'platform' });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ billing_class: 'platform' });
      const read = await admin().get(`/api/v1/ai-providers/${t.aiProviderId}`);
      expect(read.body.system_tags).toEqual({ billing_class: 'platform' });
    });

    test('403 for a restricted credential', async () => {
      const t = await tenant();
      const res = await authenticatedTestClient(userToken)
        .put(`/api/v1/ai-providers/${t.aiProviderId}/system-tags`)
        .send({ billing_class: 'platform' });
      expect(res.status).toBe(403);
    });
  });
});
