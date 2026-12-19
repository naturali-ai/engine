import {
  createScopedPrincipal,
  setupProjectWithUsers,
} from '../../fixtures/bootstrap';
import { LEDGER_ACTIONS, ledgerClient } from '../../fixtures/ledgers';
import { testClient } from '../../testClient';

/**
 * `allow_below_min_balance` lets a transfer debit its source below its
 * `min_balance`, asked with `ledgers:OverdrawLedgerAccount` on top of the
 * route's own action.
 */

const OVERDRAW = 'ledgers:OverdrawLedgerAccount';

describe('Ledger transfers below the floor', () => {
  let projectId: string;
  let client: ReturnType<typeof ledgerClient>;
  // Holds every ledger action but the overdraw.
  let plain: ReturnType<typeof ledgerClient>;

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'ledgeroverdraw',
      policyActions: LEDGER_ACTIONS,
    });
    projectId = setup.projectId;
    client = ledgerClient({ token: setup.userToken, projectId });
    const plainToken = await createScopedPrincipal({
      adminToken: setup.adminToken,
      projectId,
      username: 'ledgeroverdrawplain',
      actions: LEDGER_ACTIONS.filter((action) => {
        return action !== OVERDRAW;
      }),
    });
    plain = ledgerClient({ token: plainToken, projectId });
  }, 60_000);

  describe('POST /api/v1/ledgers/{ledger_id}/transfers', () => {
    test('with the flag, takes a floor-0 account negative', async () => {
      const ledger = await client.fundedLedger('10.00');
      const res = await client.transfer(ledger.id, {
        from: 'wallet',
        to: 'source',
        amount: '15.00',
        allow_below_min_balance: true,
      });
      expect(res.status).toBe(201);
      expect(res.body.allow_below_min_balance).toBe(true);
      const wallet = await client.getAccount(ledger.id, 'wallet');
      expect(wallet.body.balance).toBe('-5.00');
    });

    test('without the flag, the same transfer is refused', async () => {
      const ledger = await client.fundedLedger('10.00');
      const res = await client.transfer(ledger.id, {
        from: 'wallet',
        to: 'source',
        amount: '15.00',
      });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('LEDGER_INSUFFICIENT_BALANCE');
    });

    test('a frozen source is refused with the flag', async () => {
      const ledger = await client.fundedLedger('10.00');
      const frozen = await client.putAccount(ledger.id, 'wallet', {
        status: 'frozen',
      });
      expect(frozen.status).toBe(200);
      const res = await client.transfer(ledger.id, {
        from: 'wallet',
        to: 'source',
        amount: '1.00',
        allow_below_min_balance: true,
      });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('LEDGER_ACCOUNT_FROZEN');
    });

    test('every transfer read carries the flag', async () => {
      const ledger = await client.fundedLedger('10.00');
      const made = await client.transfer(ledger.id, {
        from: 'wallet',
        to: 'source',
        amount: '1.00',
        allow_below_min_balance: true,
      });
      const got = await client
        .api()
        .get(`/api/v1/ledgers/${ledger.id}/transfers/${made.body.id}`);
      expect(got.status).toBe(200);
      expect(got.body.allow_below_min_balance).toBe(true);
      const listed = await client
        .api()
        .get(`/api/v1/ledgers/${ledger.id}/transfers`);
      expect(listed.status).toBe(200);
      const flags = Object.fromEntries(
        listed.body.data.map(
          (row: { id: string; allow_below_min_balance: boolean }) => {
            return [row.id, row.allow_below_min_balance];
          }
        )
      );
      expect(flags[made.body.id]).toBe(true);
      expect(
        Object.values(flags).filter((flag) => {
          return !flag;
        })
      ).toHaveLength(1);
    });

    test('an external_ref replayed with another flag is 409', async () => {
      const ledger = await client.fundedLedger('10.00');
      const body = {
        from: 'wallet',
        to: 'source',
        amount: '1.00',
        external_ref: 'flag-replay',
      };
      const first = await client.transfer(ledger.id, body);
      expect(first.status).toBe(201);
      const same = await client.transfer(ledger.id, body);
      expect(same.status).toBe(200);
      const flagged = await client.transfer(ledger.id, {
        ...body,
        allow_below_min_balance: true,
      });
      expect(flagged.status).toBe(409);
      expect(flagged.body.error.code).toBe('LEDGER_EXTERNAL_REF_CONFLICT');
    });

    test('an idempotency key replayed with another flag is 409', async () => {
      const ledger = await client.fundedLedger('10.00');
      const body = {
        from: 'wallet',
        to: 'source',
        amount: '1.00',
        idempotency_key: 'flag-key',
      };
      expect((await client.transfer(ledger.id, body)).status).toBe(201);
      const flagged = await client.transfer(ledger.id, {
        ...body,
        allow_below_min_balance: true,
      });
      expect(flagged.status).toBe(409);
      expect(flagged.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    });

    test('401 without a token', async () => {
      const ledger = await client.fundedLedger('10.00');
      const res = await testClient
        .post(`/api/v1/ledgers/${ledger.id}/transfers`)
        .send({
          from: 'wallet',
          to: 'source',
          amount: '1.00',
          allow_below_min_balance: true,
        });
      expect(res.status).toBe(401);
    });

    test('403 with the flag to a caller without the overdraw action', async () => {
      const ledger = await client.fundedLedger('10.00');
      const res = await plain.transfer(ledger.id, {
        from: 'wallet',
        to: 'source',
        amount: '1.00',
        allow_below_min_balance: true,
      });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    });

    test('the same caller writes an unflagged transfer', async () => {
      const ledger = await client.fundedLedger('10.00');
      const res = await plain.transfer(ledger.id, {
        from: 'wallet',
        to: 'source',
        amount: '1.00',
        allow_below_min_balance: false,
      });
      expect(res.status).toBe(201);
      expect(res.body.allow_below_min_balance).toBe(false);
    });
  });

  describe('POST /api/v1/ledgers/{ledger_id}/transfer-batches', () => {
    test('checks each transfer by its own flag', async () => {
      const ledger = await client.fundedLedger('10.00');
      await client.account(ledger.id, 'shop');
      const res = await client
        .api()
        .post(`/api/v1/ledgers/${ledger.id}/transfer-batches`)
        .send({
          transfers: [
            {
              from: 'wallet',
              to: 'shop',
              amount: '15.00',
              allow_below_min_balance: true,
            },
            { from: 'shop', to: 'source', amount: '5.00' },
          ],
        });
      expect(res.status).toBe(201);
      const [first, second] = res.body.transfer_ids as string[];
      const read = (id: string) => {
        return client.api().get(`/api/v1/ledgers/${ledger.id}/transfers/${id}`);
      };
      expect((await read(first)).body.allow_below_min_balance).toBe(true);
      expect((await read(second)).body.allow_below_min_balance).toBe(false);
      const wallet = await client.getAccount(ledger.id, 'wallet');
      expect(wallet.body.balance).toBe('-5.00');
    });

    test('an unflagged transfer below its floor refuses the whole batch', async () => {
      const ledger = await client.fundedLedger('10.00');
      await client.account(ledger.id, 'shop');
      const res = await client
        .api()
        .post(`/api/v1/ledgers/${ledger.id}/transfer-batches`)
        .send({
          transfers: [
            {
              from: 'wallet',
              to: 'shop',
              amount: '15.00',
              allow_below_min_balance: true,
            },
            { from: 'shop', to: 'source', amount: '20.00' },
          ],
        });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('LEDGER_INSUFFICIENT_BALANCE');
      expect(res.body.error.meta.account).toBe('shop');
      const wallet = await client.getAccount(ledger.id, 'wallet');
      expect(wallet.body.balance).toBe('10.00');
    });

    test('403 when one transfer is flagged and the caller lacks the overdraw action', async () => {
      const ledger = await client.fundedLedger('10.00');
      await client.account(ledger.id, 'shop');
      const res = await plain
        .api()
        .post(`/api/v1/ledgers/${ledger.id}/transfer-batches`)
        .send({
          transfers: [
            { from: 'wallet', to: 'shop', amount: '1.00' },
            {
              from: 'shop',
              to: 'source',
              amount: '1.00',
              allow_below_min_balance: true,
            },
          ],
        });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    });
  });

  describe('POST /api/v1/ledgers/{ledger_id}/transfers/{transfer_id}/reverse', () => {
    /** A ledger where `shop` was paid 10.00 and spent 5.00 of it. */
    const spentShop = async () => {
      const ledger = await client.fundedLedger('10.00');
      await client.account(ledger.id, 'shop');
      const paid = await client.transfer(ledger.id, {
        from: 'wallet',
        to: 'shop',
        amount: '10.00',
      });
      await client.transfer(ledger.id, {
        from: 'shop',
        to: 'source',
        amount: '5.00',
      });
      return {
        ledger,
        path: `/api/v1/ledgers/${ledger.id}/transfers/${paid.body.id}/reverse`,
      };
    };

    test('with the flag, takes the destination below its floor', async () => {
      const { ledger, path } = await spentShop();
      const res = await client
        .api()
        .post(path)
        .send({ allow_below_min_balance: true });
      expect(res.status).toBe(201);
      expect(res.body.allow_below_min_balance).toBe(true);
      const shop = await client.getAccount(ledger.id, 'shop');
      expect(shop.body.balance).toBe('-5.00');
    });

    test('403 with the flag to a caller without the overdraw action', async () => {
      const { path } = await spentShop();
      const res = await plain
        .api()
        .post(path)
        .send({ allow_below_min_balance: true });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    });
  });
});
