import { db } from 'src/db';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { LEDGER_ACTIONS, ledgerClient } from '../../fixtures/ledgers';

/** Minor units of a two-place decimal string, exactly. */
const cents = (amount: string): bigint => {
  const [whole, fraction = ''] = amount.replace('-', '').split('.');
  const value = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
  return amount.startsWith('-') ? -value : value;
};

describe('Ledger transfers under concurrency', () => {
  let client: ReturnType<typeof ledgerClient>;

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'ledgerconcurrency',
      policyActions: LEDGER_ACTIONS,
    });
    client = ledgerClient({
      token: setup.userToken,
      projectId: setup.projectId,
    });
  }, 60_000);

  /** Every account's balance against the sum of its entries, paged through. */
  const expectBalancesMatchEntries = async (ledgerId: string) => {
    const accounts = await client
      .api()
      .get(`/api/v1/ledgers/${ledgerId}/accounts`)
      .query({ limit: 100 });
    expect(accounts.status).toBe(200);
    for (const account of accounts.body.data as Array<{
      key: string;
      balance: string;
    }>) {
      let sum = 0n;
      let cursor: string | null = null;
      do {
        const page = await client
          .api()
          .get(`/api/v1/ledgers/${ledgerId}/accounts/${account.key}/entries`)
          .query({ limit: 100, ...(cursor ? { cursor } : {}) });
        expect(page.status).toBe(200);
        for (const entry of page.body.data as Array<{
          direction: string;
          amount: string;
        }>) {
          sum +=
            entry.direction === 'credit'
              ? cents(entry.amount)
              : -cents(entry.amount);
        }
        cursor = page.body.next_cursor;
      } while (cursor);
      expect({ key: account.key, balance: cents(account.balance) }).toEqual({
        key: account.key,
        balance: sum,
      });
    }
  };

  test('parallel debits never cross the floor', async () => {
    const ledger = await client.fundedLedger('100.00');
    const results = await Promise.all(
      Array.from({ length: 30 }, () => {
        return client.transfer(ledger.id, {
          from: 'wallet',
          to: 'source',
          amount: '10.00',
        });
      })
    );
    const statuses = results.map((res) => {
      return res.status;
    });
    expect(
      statuses.filter((status) => {
        return status === 201;
      })
    ).toHaveLength(10);
    expect(
      statuses.filter((status) => {
        return status === 409;
      })
    ).toHaveLength(20);
    const wallet = await client.getAccount(ledger.id, 'wallet');
    expect(wallet.body.balance).toBe('0.00');
    await expectBalancesMatchEntries(ledger.id);
  }, 60_000);

  test('every balance equals the sum of its entries after a mixed run', async () => {
    const ledger = await client.fundedLedger('50.00');
    await client.account(ledger.id, 'shop');
    await client.account(ledger.id, 'sink', { min_balance: null });
    await Promise.all(
      Array.from({ length: 20 }, (_unused, index) => {
        const [from, to] =
          index % 3 === 0
            ? ['wallet', 'shop']
            : index % 3 === 1
              ? ['shop', 'sink']
              : ['wallet', 'sink'];
        return client.transfer(ledger.id, { from, to, amount: '3.25' });
      })
    );
    await expectBalancesMatchEntries(ledger.id);
  }, 60_000);

  describe('an account with no floor', () => {
    /**
     * Holds the account's row the way a counter update does. A transfer's
     * entry insert takes only a key-share lock, which this does not block.
     */
    const holdRow = async (args: { ledgerId: string; key: string }) => {
      const transaction = await db.sequelize.transaction();
      await db.sequelize.query(
        `SELECT a."id" FROM "ledger_accounts" a
           JOIN "ledgers" l ON l."id" = a."ledger_id"
          WHERE l."public_id" = :ledgerId AND a."key" = :key
            FOR NO KEY UPDATE`,
        { replacements: args, transaction }
      );
      return transaction;
    };

    const settledWithin = async <T>(
      promise: Promise<T>,
      ms: number
    ): Promise<T | 'waiting'> => {
      let timer: NodeJS.Timeout | undefined;
      const waiting = new Promise<'waiting'>((resolve) => {
        timer = setTimeout(() => {
          return resolve('waiting');
        }, ms);
      });
      try {
        return await Promise.race([promise, waiting]);
      } finally {
        clearTimeout(timer);
      }
    };

    test('parallel transfers into it wait on no lock of its row', async () => {
      const ledger = await client.createLedger();
      await client.account(ledger.id, 'source', { min_balance: null });
      await client.account(ledger.id, 'sink', { min_balance: null });
      const held = await holdRow({ ledgerId: ledger.id, key: 'sink' });
      try {
        const results = await settledWithin(
          Promise.all(
            Array.from({ length: 10 }, () => {
              return client
                .transfer(ledger.id, {
                  from: 'source',
                  to: 'sink',
                  amount: '1.00',
                })
                .then((res) => {
                  return res.status;
                });
            })
          ),
          10_000
        );
        expect(results).toEqual(Array(10).fill(201));
      } finally {
        await held.rollback();
      }
      const sink = await client.getAccount(ledger.id, 'sink');
      expect(sink.body.balance).toBe('10.00');
      await expectBalancesMatchEntries(ledger.id);
    }, 30_000);

    test('a bounded account under the same hold waits for it', async () => {
      const ledger = await client.createLedger();
      await client.account(ledger.id, 'source', { min_balance: null });
      await client.account(ledger.id, 'wallet');
      const held = await holdRow({ ledgerId: ledger.id, key: 'wallet' });
      const pending = client
        .transfer(ledger.id, { from: 'source', to: 'wallet', amount: '1.00' })
        .then((res) => {
          return res.status;
        });
      try {
        expect(await settledWithin(pending, 1_000)).toBe('waiting');
      } finally {
        await held.rollback();
      }
      expect(await pending).toBe(201);
    }, 30_000);
  });
});
