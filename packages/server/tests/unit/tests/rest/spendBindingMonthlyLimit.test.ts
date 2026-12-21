import { declareOrganizationQuotaRefusals } from 'src/errors';
import { eventBus, type NaturaliEngineEvent } from 'src/lib/eventBus';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { ledgerClient } from '../../fixtures/ledgers';
import { holdsThroughout, pollUntil } from '../../fixtures/poll';
import { freshProjectAndAgent } from '../../fixtures/quotaSeed';
import {
  startStubChatProvider,
  type StubChatProvider,
} from '../../fixtures/stubChatProvider';
import { authenticatedTestClient, testClient } from '../../testClient';

/**
 * A spend binding's monthly limit bounds what it charges in a UTC calendar
 * month. The stub provider reports one input and one output token, each
 * priced at 0.25 USD, so every generation is charged 0.50.
 */

const MODEL = 'spend-limit-model';
const PREFIX_ENV = 'NATURALI_ENGINE_SYSTEM_TAG_PREFIX';
const EXCEEDED = 'spend_bindings.monthly_limit_exceeded';

describe('spend binding monthly limit', () => {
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
      prefix: 'spendlimit',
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

  /** A bound organization whose wallet holds 10.00, with `extra` on the binding. */
  const bound = async (extra: Record<string, unknown> = {}) => {
    seq += 1;
    const fresh = await freshProjectAndAgent({
      adminToken,
      name: `spendlimit-tenant-${seq}`,
      baseUrl: stub.baseUrl,
      defaultModel: MODEL,
    });
    const organization = await admin()
      .post('/api/v1/organizations')
      .send({ name: `Spend limit ${seq}`, owner_id: ownerId });
    expect(organization.status).toBe(201);
    const added = await admin().put(
      `/api/v1/organizations/${organization.body.id}/projects/${fresh.projectPublicId}`
    );
    expect(added.status).toBe(204);
    const ledgers = ledgerClient({
      token: adminToken,
      projectId: billingProjectId,
    });
    const ledger = await ledgers.createLedger({ unit: 'USD', scale: 2 });
    await ledgers.account(ledger.id, 'source', { min_balance: null });
    await ledgers.account(ledger.id, 'revenue', { min_balance: null });
    await ledgers.account(ledger.id, 'wallet');
    await ledgers.transfer(ledger.id, {
      from: 'source',
      to: 'wallet',
      amount: '10.00',
    });
    const binding = await admin()
      .post('/api/v1/spend-bindings')
      .send({
        payer: { ledger_id: ledger.id, key: 'wallet' },
        pays_for: { type: 'organization', id: organization.body.id },
        to: 'revenue',
        ...extra,
      });
    expect(binding.status).toBe(201);
    return {
      bindingId: binding.body.id as string,
      body: binding.body,
      agentId: fresh.agentPublicId,
      aiProviderId: fresh.aiProviderPublicId,
    };
  };

  const generate = (agentId: string) => {
    return admin()
      .post(`/api/v1/agents/${agentId}/generate?wait=true`)
      .send({ messages: [{ role: 'user', content: 'hello' }] });
  };

  const readBinding = async (id: string) => {
    const res = await admin().get(`/api/v1/spend-bindings/${id}`);
    expect(res.status).toBe(200);
    return res.body;
  };

  /** The one exceeded event `action` fires, emitted after its charge commits. */
  const exceededEvents = async (
    action: () => Promise<void>
  ): Promise<NaturaliEngineEvent[]> => {
    const captured: NaturaliEngineEvent[] = [];
    const handler = (event: NaturaliEngineEvent) => {
      if (event.type === EXCEEDED) captured.push(event);
    };
    eventBus.on('naturali-engine:event', handler);
    try {
      await action();
      await pollUntil({
        read: () => {
          return captured.length;
        },
        done: (count) => {
          return count >= 1;
        },
      });
      await holdsThroughout({
        read: () => {
          return captured.length;
        },
        check: (count) => {
          expect(count).toBe(1);
        },
      });
    } finally {
      eventBus.off('naturali-engine:event', handler);
    }
    return captured;
  };

  describe('POST and PATCH /api/v1/spend-bindings', () => {
    test('a binding with no limit reads null, enforce and nothing charged', async () => {
      const { body } = await bound();
      expect(body).toMatchObject({
        monthly_limit: null,
        monthly_limit_mode: 'enforce',
        monthly_charged: '0.00',
      });
    });

    test('creates a binding with a monthly limit', async () => {
      const { body } = await bound({
        monthly_limit: '25.00',
        monthly_limit_mode: 'monitor',
      });
      expect(body).toMatchObject({
        monthly_limit: '25.00',
        monthly_limit_mode: 'monitor',
        monthly_charged: '0.00',
      });
    });

    test('updates and clears the monthly limit', async () => {
      const { bindingId } = await bound();
      const set = await admin()
        .patch(`/api/v1/spend-bindings/${bindingId}`)
        .send({ monthly_limit: '3.50', monthly_limit_mode: 'monitor' });
      expect(set.status).toBe(200);
      expect(set.body).toMatchObject({
        monthly_limit: '3.50',
        monthly_limit_mode: 'monitor',
      });
      const cleared = await admin()
        .patch(`/api/v1/spend-bindings/${bindingId}`)
        .send({ monthly_limit: null });
      expect(cleared.status).toBe(200);
      expect(cleared.body).toMatchObject({
        monthly_limit: null,
        monthly_limit_mode: 'monitor',
      });
    });

    test.each([
      [{ monthly_limit: '1.005' }, 'monthly_limit'],
      [{ monthly_limit: '-1.00' }, 'monthly_limit'],
      [{ monthly_limit: 'ten' }, 'monthly_limit'],
    ])('400 for %j', async (patch, field) => {
      const { bindingId } = await bound();
      const res = await admin()
        .patch(`/api/v1/spend-bindings/${bindingId}`)
        .send(patch);
      expect(res.status).toBe(400);
      expect(res.body.error.meta).toMatchObject({ field });
    });

    test('400 for an unknown monthly_limit_mode', async () => {
      const { bindingId } = await bound();
      const res = await admin()
        .patch(`/api/v1/spend-bindings/${bindingId}`)
        .send({ monthly_limit_mode: 'warn' });
      expect(res.status).toBe(400);
    });

    test('401 without a credential', async () => {
      const res = await testClient
        .patch('/api/v1/spend-bindings/spb_missing')
        .send({ monthly_limit: '1.00' });
      expect(res.status).toBe(401);
    });

    test('403 for a restricted credential', async () => {
      const { bindingId } = await bound();
      const res = await authenticatedTestClient(userToken)
        .patch(`/api/v1/spend-bindings/${bindingId}`)
        .send({ monthly_limit: '1.00' });
      expect(res.status).toBe(403);
    });
  });

  describe('enforce', () => {
    test('refuses a charged call once the month reaches the limit', async () => {
      const t = await bound({ monthly_limit: '1.00' });

      const events = await exceededEvents(async () => {
        expect((await generate(t.agentId)).status).toBe(200);
        expect((await generate(t.agentId)).status).toBe(200);
      });
      expect((await readBinding(t.bindingId)).monthly_charged).toBe('1.00');
      expect(events).toHaveLength(1);

      const refused = await generate(t.agentId);
      expect(refused.status).toBe(429);
      expect(refused.body.error.code).toBe('SPEND_LIMIT_REACHED');
      expect(refused.body.error.meta).toMatchObject({
        used: '1.00',
        limit: '1.00',
      });
    });

    test('the refusal is the code, status and hint the deployment registers', async () => {
      declareOrganizationQuotaRefusals({
        refusals: {
          spend_limit: {
            code: 'SPENDING_CAP_REACHED',
            status: 403,
            hint: 'Raise your spending cap.',
            meta: { resource: 'spending_cap' },
          },
        },
      });
      const t = await bound({ monthly_limit: '0.50' });
      expect((await generate(t.agentId)).status).toBe(200);

      const res = await generate(t.agentId);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('SPENDING_CAP_REACHED');
      expect(res.body.error.hint).toBe('Raise your spending cap.');
      expect(res.body.error.meta).toMatchObject({
        resource: 'spending_cap',
        used: '0.50',
        limit: '0.50',
      });
    });

    test('lowering the limit below what was charged refuses the next call', async () => {
      const t = await bound({ monthly_limit: '5.00' });
      expect((await generate(t.agentId)).status).toBe(200);

      const lowered = await admin()
        .patch(`/api/v1/spend-bindings/${t.bindingId}`)
        .send({ monthly_limit: '0.25' });
      expect(lowered.status).toBe(200);
      expect(lowered.body.monthly_charged).toBe('0.50');

      expect((await generate(t.agentId)).status).toBe(429);
    });

    test('a call the binding does not charge runs past the limit', async () => {
      const t = await bound({
        monthly_limit: '0.00',
        charges: { provider_system_tags: { billing_class: ['platform'] } },
      });
      expect((await generate(t.agentId)).status).toBe(200);
      expect((await readBinding(t.bindingId)).monthly_charged).toBe('0.00');

      const tagged = await admin()
        .put(`/api/v1/ai-providers/${t.aiProviderId}/system-tags`)
        .send({ billing_class: 'platform' });
      expect(tagged.status).toBe(200);
      expect((await generate(t.agentId)).status).toBe(429);
    });
  });

  describe('monitor', () => {
    test('refuses nothing and fires one event when the month crosses the limit', async () => {
      const t = await bound({
        monthly_limit: '0.50',
        monthly_limit_mode: 'monitor',
      });

      const events = await exceededEvents(async () => {
        for (let call = 0; call < 3; call += 1) {
          expect((await generate(t.agentId)).status).toBe(200);
        }
      });

      expect((await readBinding(t.bindingId)).monthly_charged).toBe('1.50');
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        resourceType: 'spend_binding',
        resourceId: t.bindingId,
        data: expect.objectContaining({ used: '0.50', limit: '0.50' }),
      });
    });
  });

  describe('the month', () => {
    test('the count resets when the UTC month turns', async () => {
      jest.useFakeTimers({ advanceTimers: true });
      jest.setSystemTime(Date.UTC(2025, 0, 31, 23, 50));
      try {
        const t = await bound({ monthly_limit: '0.50' });
        expect((await generate(t.agentId)).status).toBe(200);
        expect((await generate(t.agentId)).status).toBe(429);

        jest.setSystemTime(Date.UTC(2025, 1, 1, 0, 0, 30));

        expect((await readBinding(t.bindingId)).monthly_charged).toBe('0.00');
        expect((await generate(t.agentId)).status).toBe(200);
        expect((await readBinding(t.bindingId)).monthly_charged).toBe('0.50');
      } finally {
        jest.useRealTimers();
      }
    });
  });
});
