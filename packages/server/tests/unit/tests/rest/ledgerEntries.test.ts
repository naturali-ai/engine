import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { LEDGER_ACTIONS, ledgerClient } from '../../fixtures/ledgers';
import { authenticatedTestClient, testClient } from '../../testClient';

type Entry = {
  transfer_id: string;
  direction: string;
  amount: string;
  balance_after: string;
  counterparty: string;
  metadata: Record<string, unknown> | null;
};

describe('Ledger entries and statements', () => {
  let projectId: string;
  let noPermToken: string;
  let client: ReturnType<typeof ledgerClient>;

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'ledgerentries',
      policyActions: LEDGER_ACTIONS,
    });
    projectId = setup.projectId;
    noPermToken = setup.noPermToken as string;
    client = ledgerClient({ token: setup.userToken, projectId });
  }, 60_000);

  /** wallet: +100 from source, then -10 (proj_a), -5 (proj_b), -2.5 (none) to shop. */
  const spentLedger = async () => {
    const ledger = await client.fundedLedger('100.00');
    await client.account(ledger.id, 'shop', { min_balance: null });
    for (const [amount, metadata] of [
      ['10.00', { project_id: 'proj_a' }],
      ['5.00', { project_id: 'proj_b' }],
      ['2.50', undefined],
    ] as const) {
      const res = await client.transfer(ledger.id, {
        from: 'wallet',
        to: 'shop',
        amount,
        ...(metadata ? { metadata } : {}),
      });
      expect(res.status).toBe(201);
    }
    return ledger;
  };

  const entries = async (args: {
    ledgerId: string;
    key: string;
    query?: Record<string, string | number>;
  }) => {
    const res = await client
      .api()
      .get(`/api/v1/ledgers/${args.ledgerId}/accounts/${args.key}/entries`)
      .query(args.query ?? {});
    expect(res.status).toBe(200);
    return res.body as { data: Entry[]; next_cursor: string | null };
  };

  describe('GET /api/v1/ledgers/{ledger_id}/accounts/{key}/entries', () => {
    test('lists the entries newest first with the balance after each', async () => {
      const ledger = await spentLedger();
      const page = await entries({ ledgerId: ledger.id, key: 'wallet' });
      expect(
        page.data.map((entry) => {
          return [
            entry.direction,
            entry.amount,
            entry.balance_after,
            entry.counterparty,
          ];
        })
      ).toEqual([
        ['debit', '2.50', '82.50', 'shop'],
        ['debit', '5.00', '85.00', 'shop'],
        ['debit', '10.00', '90.00', 'shop'],
        ['credit', '100.00', '100.00', 'source'],
      ]);
    });

    test('an unbounded account reads its running balance too', async () => {
      const ledger = await spentLedger();
      const page = await entries({ ledgerId: ledger.id, key: 'shop' });
      expect(
        page.data.map((entry) => {
          return entry.balance_after;
        })
      ).toEqual(['17.50', '15.00', '10.00']);
    });

    test('pages with a cursor', async () => {
      const ledger = await spentLedger();
      const first = await entries({
        ledgerId: ledger.id,
        key: 'wallet',
        query: { limit: 3 },
      });
      expect(first.data).toHaveLength(3);
      expect(first.next_cursor).not.toBeNull();
      const second = await entries({
        ledgerId: ledger.id,
        key: 'wallet',
        query: { limit: 3, cursor: first.next_cursor as string },
      });
      expect(
        second.data.map((entry) => {
          return entry.amount;
        })
      ).toEqual(['100.00']);
      expect(second.next_cursor).toBeNull();
    });

    test('filters by the transfer metadata', async () => {
      const ledger = await spentLedger();
      const page = await entries({
        ledgerId: ledger.id,
        key: 'wallet',
        query: { metadata: JSON.stringify({ project_id: 'proj_a' }) },
      });
      expect(
        page.data.map((entry) => {
          return [entry.amount, entry.metadata];
        })
      ).toEqual([['10.00', { project_id: 'proj_a' }]]);
    });

    test('an unknown account is 404', async () => {
      const ledger = await spentLedger();
      const res = await client
        .api()
        .get(`/api/v1/ledgers/${ledger.id}/accounts/nobody/entries`);
      expect(res.status).toBe(404);
    });

    test('401 without a token', async () => {
      const ledger = await spentLedger();
      const res = await testClient.get(
        `/api/v1/ledgers/${ledger.id}/accounts/wallet/entries`
      );
      expect(res.status).toBe(401);
    });

    test('a caller without the action reads 404', async () => {
      const ledger = await spentLedger();
      const res = await authenticatedTestClient(noPermToken).get(
        `/api/v1/ledgers/${ledger.id}/accounts/wallet/entries`
      );
      expect(res.status).toBe(404);
    });
  });

  describe('GET /api/v1/ledgers/{ledger_id}/accounts/{key}/statement', () => {
    const statement = (args: {
      ledgerId: string;
      key: string;
      query: Record<string, string>;
    }) => {
      return client
        .api()
        .get(`/api/v1/ledgers/${args.ledgerId}/accounts/${args.key}/statement`)
        .query(args.query);
    };

    const always = {
      from: '2000-01-01T00:00:00.000Z',
      to: '2100-01-01T00:00:00.000Z',
    };

    test('sums the period from the entries', async () => {
      const ledger = await spentLedger();
      const res = await statement({
        ledgerId: ledger.id,
        key: 'wallet',
        query: always,
      });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        ledger_id: ledger.id,
        account: 'wallet',
        opening_balance: '0.00',
        credits: '100.00',
        debits: '17.50',
        closing_balance: '82.50',
      });
      expect(res.body.groups).toBeUndefined();
    });

    test('a period after every entry opens at the balance', async () => {
      const ledger = await spentLedger();
      const res = await statement({
        ledgerId: ledger.id,
        key: 'wallet',
        query: {
          from: '2099-01-01T00:00:00.000Z',
          to: '2100-01-01T00:00:00.000Z',
        },
      });
      expect(res.body).toMatchObject({
        opening_balance: '82.50',
        credits: '0.00',
        debits: '0.00',
        closing_balance: '82.50',
      });
    });

    test('groups by a metadata key, the groups summing to the totals', async () => {
      const ledger = await spentLedger();
      const res = await statement({
        ledgerId: ledger.id,
        key: 'wallet',
        query: { ...always, group_by: 'metadata.project_id' },
      });
      expect(res.status).toBe(200);
      expect(res.body.group_by).toBe('metadata.project_id');
      expect(res.body.groups).toEqual([
        { value: 'proj_a', credits: '0.00', debits: '10.00' },
        { value: 'proj_b', credits: '0.00', debits: '5.00' },
        { value: null, credits: '100.00', debits: '2.50' },
      ]);
      const cents = (field: 'credits' | 'debits') => {
        return res.body.groups.reduce(
          (sum: number, group: Record<string, string>) => {
            return sum + Math.round(Number(group[field]) * 100);
          },
          0
        );
      };
      expect(cents('credits')).toBe(Math.round(Number(res.body.credits) * 100));
      expect(cents('debits')).toBe(Math.round(Number(res.body.debits) * 100));
    });

    test.each([
      ['a group_by outside metadata', { ...always, group_by: 'direction' }],
      ['no from', { to: always.to }],
      ['a to before from', { from: always.to, to: always.from }],
    ])('%s is 400', async (_name, query) => {
      const ledger = await spentLedger();
      const res = await statement({
        ledgerId: ledger.id,
        key: 'wallet',
        query,
      });
      expect(res.status).toBe(400);
    });
  });
});
