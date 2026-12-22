import { declareOrganizationQuotaRefusals } from 'src/errors';
import { eventBus, type NaturaliEngineEvent } from 'src/lib/eventBus';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { ledgerClient } from '../../fixtures/ledgers';
import { pollUntil } from '../../fixtures/poll';
import { authenticatedTestClient, testClient } from '../../testClient';

/** Spend the operator metered itself, charged to and checked on a binding. */
describe('spend binding operator charges', () => {
  let adminToken: string;
  let userToken: string;
  let ownerId: string;
  let billingProjectId: string;
  let seq = 0;

  const admin = () => {
    return authenticatedTestClient(adminToken);
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'spendcharge',
      policyActions: [],
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;
    ownerId = setup.userId;
    billingProjectId = setup.projectId;
  });

  afterEach(() => {
    declareOrganizationQuotaRefusals({ refusals: {} });
  });

  /** A bound organization whose wallet, floor 0, holds 10.0000. */
  const bound = async (extra: Record<string, unknown> = {}) => {
    seq += 1;
    const organization = await admin()
      .post('/api/v1/organizations')
      .send({ name: `Spend charge ${seq}`, owner_id: ownerId });
    expect(organization.status).toBe(201);
    const ledgers = ledgerClient({
      token: adminToken,
      projectId: billingProjectId,
    });
    const ledger = await ledgers.createLedger({ unit: 'USD', scale: 4 });
    await ledgers.account(ledger.id, 'source', { min_balance: null });
    await ledgers.account(ledger.id, 'revenue', { min_balance: null });
    await ledgers.account(ledger.id, 'wallet');
    await ledgers.transfer(ledger.id, {
      from: 'source',
      to: 'wallet',
      amount: '10.0000',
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
      id: binding.body.id as string,
      balance: async (): Promise<string> => {
        return (await ledgers.getAccount(ledger.id, 'wallet')).body.balance;
      },
      freeze: async () => {
        const res = await ledgers.putAccount(ledger.id, 'wallet', {
          status: 'frozen',
        });
        expect(res.status).toBe(200);
      },
    };
  };

  const charge = (id: string, body: Record<string, unknown> = {}) => {
    return admin()
      .post(`/api/v1/spend-bindings/${id}/charges`)
      .send({ amount: '0.0125', external_ref: 'batch-1', ...body });
  };

  const check = (id: string) => {
    return admin().post(`/api/v1/spend-bindings/${id}/check`).send();
  };

  const monthlyCharged = async (id: string): Promise<string> => {
    const res = await admin().get(`/api/v1/spend-bindings/${id}`);
    return res.body.monthly_charged;
  };

  const eventsOf = async (
    count: number,
    action: () => Promise<void>
  ): Promise<NaturaliEngineEvent[]> => {
    const captured: NaturaliEngineEvent[] = [];
    const handler = (event: NaturaliEngineEvent) => {
      if (event.type.startsWith('spend_bindings.')) captured.push(event);
    };
    eventBus.on('naturali-engine:event', handler);
    try {
      await action();
      await pollUntil({
        read: () => {
          return captured.length;
        },
        done: (length) => {
          return length >= count;
        },
      });
    } finally {
      eventBus.off('naturali-engine:event', handler);
    }
    return captured;
  };

  describe('POST /api/v1/spend-bindings/:spend_binding_id/charges', () => {
    test('debits the payer and counts in the month', async () => {
      const binding = await bound();

      const res = await charge(binding.id, {
        description: 'function executions',
        metadata: { executions: 42 },
      });

      expect(res.status).toBe(201);
      expect(res.body).toEqual({
        external_ref: 'batch-1',
        amount: '0.0125',
        balance: '9.9875',
        monthly_charged: '0.0125',
      });
      expect(await binding.balance()).toBe('9.9875');
    });

    test('the same reference charges once, concurrent requests included', async () => {
      const binding = await bound();

      const results = await Promise.all(
        [1, 2, 3, 4].map(() => {
          return charge(binding.id);
        })
      );

      const statuses = results.map((res) => {
        return res.status;
      });
      expect(statuses.sort()).toEqual([200, 200, 200, 201]);
      expect((await charge(binding.id)).status).toBe(200);
      expect(await binding.balance()).toBe('9.9875');
      expect(await monthlyCharged(binding.id)).toBe('0.0125');
    });

    test('the same reference with another amount is refused', async () => {
      const binding = await bound();
      await charge(binding.id);

      const res = await charge(binding.id, { amount: '1' });

      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('LEDGER_EXTERNAL_REF_CONFLICT');
      expect(await monthlyCharged(binding.id)).toBe('0.0125');
    });

    test('takes the payer below its floor, since the spend happened', async () => {
      const binding = await bound();

      const res = await charge(binding.id, { amount: '12' });

      expect(res.status).toBe(201);
      expect(res.body.balance).toBe('-2.0000');
    });

    test('fires the balance and the limit events', async () => {
      const binding = await bound({
        low_balance: '9.00',
        monthly_limit: '1.00',
      });

      const events = await eventsOf(2, async () => {
        await charge(binding.id, { amount: '1.5' });
      });

      expect(
        events
          .map((event) => {
            return event.type;
          })
          .sort()
      ).toEqual([
        'spend_bindings.balance_low',
        'spend_bindings.monthly_limit_exceeded',
      ]);
    });

    test('a frozen payer is refused and nothing is counted', async () => {
      const binding = await bound();
      await binding.freeze();

      const res = await charge(binding.id);

      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('LEDGER_ACCOUNT_FROZEN');
      expect(await monthlyCharged(binding.id)).toBe('0.0000');
    });

    test.each([
      ['no amount', { amount: undefined }],
      ['a zero amount', { amount: '0' }],
      ['a negative amount', { amount: '-1' }],
      ['more decimals than the ledger keeps', { amount: '0.00001' }],
      ['no reference', { external_ref: undefined }],
      ['an empty reference', { external_ref: '' }],
      ['an unknown field', { project_id: 'proj_x' }],
    ])('refuses %s', async (_name, body) => {
      const binding = await bound();

      const res = await charge(binding.id, body);

      expect(res.status).toBe(400);
      expect(await binding.balance()).toBe('10.0000');
    });

    test('an unknown binding is 404', async () => {
      expect((await charge('spb_missing')).status).toBe(404);
    });
  });

  describe('POST /api/v1/spend-bindings/:spend_binding_id/check', () => {
    test('answers 204 while the payer can pay', async () => {
      const binding = await bound({ monthly_limit: '5.00' });

      expect((await check(binding.id)).status).toBe(204);
    });

    test('refuses at the floor as a model call is refused, and fires the event', async () => {
      const binding = await bound();
      await charge(binding.id, { amount: '10' });

      const events = await eventsOf(1, async () => {
        const res = await check(binding.id);
        expect(res.status).toBe(402);
        expect(res.body.error.code).toBe('SPEND_UNPAYABLE');
        expect(res.body.error.meta).toMatchObject({ balance: '0.0000' });
      });

      expect(events[0].type).toBe('spend_bindings.refused');
    });

    test('refuses once the month reaches an enforced limit', async () => {
      const binding = await bound({ monthly_limit: '1.00' });
      await charge(binding.id, { amount: '1' });

      const res = await check(binding.id);

      expect(res.status).toBe(429);
      expect(res.body.error.code).toBe('SPEND_LIMIT_REACHED');
      expect(res.body.error.meta).toMatchObject({
        used: '1.0000',
        limit: '1.0000',
      });
    });

    test("answers the deployment's registered refusal", async () => {
      declareOrganizationQuotaRefusals({
        refusals: {
          wallet: {
            code: 'INSUFFICIENT_CREDIT',
            status: 402,
            hint: 'Add credit.',
            meta: {},
          },
        },
      });
      const binding = await bound();
      await charge(binding.id, { amount: '10' });

      const res = await check(binding.id);

      expect(res.status).toBe(402);
      expect(res.body.error.code).toBe('INSUFFICIENT_CREDIT');
    });

    test('an unknown binding is 404', async () => {
      expect((await check('spb_missing')).status).toBe(404);
    });
  });

  describe('access', () => {
    test.each(['charges', 'check'])(
      '%s takes an unrestricted credential',
      async (route) => {
        const binding = await bound();
        const path = `/api/v1/spend-bindings/${binding.id}/${route}`;
        const body = { amount: '1', external_ref: 'x' };

        const anonymous = await testClient.post(path).send(body);
        const user = await authenticatedTestClient(userToken)
          .post(path)
          .send(body);

        expect(anonymous.status).toBe(401);
        expect(user.status).toBe(403);
        expect(await binding.balance()).toBe('10.0000');
      }
    );
  });
});
