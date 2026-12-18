import {
  createScopedPrincipal,
  setupProjectWithUsers,
} from '../../fixtures/bootstrap';
import { LEDGER_ACTIONS, ledgerClient } from '../../fixtures/ledgers';
import { authenticatedTestClient, testClient } from '../../testClient';

describe('Ledgers', () => {
  let projectId: string;
  let noPermToken: string;
  // Reads every ledger resource and writes none: a write refused to a caller
  // who can see the ledger is `403`, where one who cannot reads `404`.
  let readerToken: string;
  let client: ReturnType<typeof ledgerClient>;

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'ledgers',
      policyActions: LEDGER_ACTIONS,
    });
    projectId = setup.projectId;
    noPermToken = setup.noPermToken as string;
    client = ledgerClient({ token: setup.userToken, projectId });
    readerToken = await createScopedPrincipal({
      adminToken: setup.adminToken,
      projectId,
      username: 'ledgersreader',
      actions: LEDGER_ACTIONS.filter((action) => {
        return /:(Get|List)/.test(action);
      }),
    });
  }, 60_000);

  describe('POST /api/v1/ledgers', () => {
    test('creates a ledger', async () => {
      const res = await client
        .api()
        .post('/api/v1/ledgers')
        .send({
          project_id: projectId,
          name: 'credits-create',
          unit: 'BRL',
          scale: 2,
          description: 'Prepaid credits',
          metadata: { team: 'billing' },
        });
      expect(res.status).toBe(201);
      expect(res.body.id).toMatch(/^ldg_/);
      expect(res.body).toMatchObject({
        project_id: projectId,
        name: 'credits-create',
        unit: 'BRL',
        scale: 2,
        description: 'Prepaid credits',
        metadata: { team: 'billing' },
      });
      expect(res.body.srn).toBe(
        `srn:project/${projectId}/ledger/${res.body.id}`
      );
    });

    test('a second ledger of the same name is 409', async () => {
      await client.createLedger({ name: 'credits-twice' });
      const res = await client.api().post('/api/v1/ledgers').send({
        project_id: projectId,
        name: 'credits-twice',
        unit: 'BRL',
        scale: 2,
      });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('NAME_CONFLICT');
    });

    test.each([[-1], [19], [1.5]])('scale %p is 400', async (scale) => {
      const res = await client
        .api()
        .post('/api/v1/ledgers')
        .send({
          project_id: projectId,
          name: `bad-${scale}`,
          unit: 'BRL',
          scale,
        });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('401 without a token', async () => {
      const res = await testClient
        .post('/api/v1/ledgers')
        .send({ project_id: projectId, name: 'x', unit: 'BRL', scale: 2 });
      expect(res.status).toBe(401);
    });

    test('403 without the action', async () => {
      const res = await authenticatedTestClient(noPermToken)
        .post('/api/v1/ledgers')
        .send({ project_id: projectId, name: 'x', unit: 'BRL', scale: 2 });
      expect(res.status).toBe(403);
    });
  });

  describe('GET /api/v1/ledgers', () => {
    test('lists the ledgers', async () => {
      const ledger = await client.createLedger();
      const res = await client
        .api()
        .get('/api/v1/ledgers')
        .query({ project_id: projectId, limit: 100 });
      expect(res.status).toBe(200);
      expect(
        res.body.data.map((row: { id: string }) => {
          return row.id;
        })
      ).toContain(ledger.id);
    });
  });

  describe('GET /api/v1/ledgers/{ledger_id}', () => {
    test('returns the ledger', async () => {
      const ledger = await client.createLedger();
      const res = await client.api().get(`/api/v1/ledgers/${ledger.id}`);
      expect(res.status).toBe(200);
      expect(res.body.id).toBe(ledger.id);
    });

    test('an unknown ledger is 404', async () => {
      const res = await client.api().get('/api/v1/ledgers/ldg_missing');
      expect(res.status).toBe(404);
    });

    test('a caller without the action reads 404', async () => {
      const ledger = await client.createLedger();
      const res = await authenticatedTestClient(noPermToken).get(
        `/api/v1/ledgers/${ledger.id}`
      );
      expect(res.status).toBe(404);
    });
  });

  describe('PATCH /api/v1/ledgers/{ledger_id}', () => {
    test('renames the ledger', async () => {
      const ledger = await client.createLedger();
      const res = await client
        .api()
        .patch(`/api/v1/ledgers/${ledger.id}`)
        .send({ name: `renamed-${ledger.id}`, description: null });
      expect(res.status).toBe(200);
      expect(res.body.name).toBe(`renamed-${ledger.id}`);
    });

    test('null clears metadata, which then reads as absent', async () => {
      const ledger = await client.createLedger({ metadata: { plan: 'pro' } });
      const res = await client
        .api()
        .patch(`/api/v1/ledgers/${ledger.id}`)
        .send({ metadata: null });
      expect(res.status).toBe(200);
      expect(res.body.metadata).toBeUndefined();
      const read = await client.api().get(`/api/v1/ledgers/${ledger.id}`);
      expect(read.body.metadata).toBeUndefined();
    });

    test.each([
      ['unit', 'USD'],
      ['scale', 4],
    ])('%s is immutable: 400', async (field, value) => {
      const ledger = await client.createLedger();
      const res = await client
        .api()
        .patch(`/api/v1/ledgers/${ledger.id}`)
        .send({ [field]: value });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });
  });

  describe('DELETE /api/v1/ledgers/{ledger_id}', () => {
    test('deletes a ledger with no transfer', async () => {
      const ledger = await client.createLedger();
      await client.account(ledger.id, 'only');
      const res = await client.api().delete(`/api/v1/ledgers/${ledger.id}`);
      expect(res.status).toBe(204);
      const gone = await client.api().get(`/api/v1/ledgers/${ledger.id}`);
      expect(gone.status).toBe(404);
    });

    test('refuses a ledger holding a transfer', async () => {
      const ledger = await client.fundedLedger();
      const res = await client.api().delete(`/api/v1/ledgers/${ledger.id}`);
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('LEDGER_HAS_TRANSFERS');
    });

    test('403 for a caller who reads but may not delete', async () => {
      const ledger = await client.createLedger();
      const res = await authenticatedTestClient(readerToken).delete(
        `/api/v1/ledgers/${ledger.id}`
      );
      expect(res.status).toBe(403);
    });
  });

  describe('PUT /api/v1/ledgers/{ledger_id}/accounts/{key}', () => {
    test('creates an account with a zero floor', async () => {
      const ledger = await client.createLedger();
      const res = await client.putAccount(ledger.id, 'actor:actor_abc', {
        metadata: { plan: 'pro' },
      });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        ledger_id: ledger.id,
        key: 'actor:actor_abc',
        balance: '0.00',
        min_balance: '0.00',
        status: 'active',
        metadata: { plan: 'pro' },
        balance_updated_at: null,
      });
      expect(res.body.srn).toBe(
        `srn:project/${projectId}/ledger/${ledger.id}/ledger_account/actor:actor_abc`
      );
    });

    test('updates an existing account: 200', async () => {
      const ledger = await client.createLedger();
      await client.account(ledger.id, 'acc');
      const res = await client.putAccount(ledger.id, 'acc', {
        min_balance: '-50',
        status: 'frozen',
      });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        min_balance: '-50.00',
        status: 'frozen',
      });
    });

    test('creates an unbounded account', async () => {
      const ledger = await client.createLedger();
      const res = await client.putAccount(ledger.id, 'open', {
        min_balance: null,
      });
      expect(res.status).toBe(201);
      expect(res.body.min_balance).toBeNull();
    });

    test.each([
      ['clearing the floor', { min_balance: '0' }, { min_balance: null }],
      [
        'setting a floor on an unbounded account',
        { min_balance: null },
        { min_balance: '0' },
      ],
    ])('%s is 400', async (_name, created, update) => {
      const ledger = await client.createLedger();
      await client.account(ledger.id, 'fixed', created);
      const res = await client.putAccount(ledger.id, 'fixed', update);
      expect(res.status).toBe(400);
      expect(res.body.error.meta.field).toBe('min_balance');
    });

    test.each([
      ['more decimals than the scale', { min_balance: '1.001' }],
      ['a number', { min_balance: 10 }],
      ['an unknown status', { status: 'closed' }],
    ])('%s is 400', async (_name, body) => {
      const ledger = await client.createLedger();
      const res = await client.putAccount(ledger.id, 'acc', body);
      expect(res.status).toBe(400);
    });

    test('a key no SRN can hold is 400', async () => {
      const ledger = await client.createLedger();
      const res = await client.putAccount(ledger.id, '-bad', {});
      expect(res.status).toBe(400);
    });

    test('403 without the action', async () => {
      const ledger = await client.createLedger();
      const res = await authenticatedTestClient(readerToken)
        .put(`/api/v1/ledgers/${ledger.id}/accounts/acc`)
        .send({});
      expect(res.status).toBe(403);
    });
  });

  describe('GET /api/v1/ledgers/{ledger_id}/accounts', () => {
    test('lists the accounts in key order', async () => {
      const ledger = await client.fundedLedger('7.25');
      const res = await client
        .api()
        .get(`/api/v1/ledgers/${ledger.id}/accounts`);
      expect(res.status).toBe(200);
      expect(
        res.body.data.map((row: { key: string; balance: string }) => {
          return [row.key, row.balance];
        })
      ).toEqual([
        ['source', '-7.25'],
        ['wallet', '7.25'],
      ]);
    });
  });

  describe('GET /api/v1/ledgers/{ledger_id}/accounts/{key}', () => {
    test('an unknown account is 404', async () => {
      const ledger = await client.createLedger();
      const res = await client.getAccount(ledger.id, 'nobody');
      expect(res.status).toBe(404);
    });
  });

  describe('POST /api/v1/ledgers/{ledger_id}/transfers', () => {
    test('moves the amount and writes both entries', async () => {
      const ledger = await client.fundedLedger();
      await client.account(ledger.id, 'shop');
      const res = await client.transfer(ledger.id, {
        from: 'wallet',
        to: 'shop',
        amount: '12.5',
        description: 'Order 1',
        metadata: { project_id: 'proj_a' },
      });
      expect(res.status).toBe(201);
      expect(res.body.id).toMatch(/^ltr_/);
      expect(res.body).toMatchObject({
        ledger_id: ledger.id,
        from: 'wallet',
        to: 'shop',
        amount: '12.50',
        external_ref: null,
        description: 'Order 1',
        metadata: { project_id: 'proj_a' },
        reverses_transfer_id: null,
      });
      const wallet = await client.getAccount(ledger.id, 'wallet');
      expect(wallet.body.balance).toBe('87.50');
      expect(wallet.body.balance_updated_at).not.toBeNull();
      const shop = await client.getAccount(ledger.id, 'shop');
      expect(shop.body.balance).toBe('12.50');
    });

    test('below the floor is 409 with what was refused', async () => {
      const ledger = await client.fundedLedger('10.00');
      const res = await client.transfer(ledger.id, {
        from: 'wallet',
        to: 'source',
        amount: '10.01',
      });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('LEDGER_INSUFFICIENT_BALANCE');
      expect(res.body.error.meta).toEqual({
        account: 'wallet',
        balance: '10.00',
        min_balance: '0.00',
        amount: '10.01',
      });
      const wallet = await client.getAccount(ledger.id, 'wallet');
      expect(wallet.body.balance).toBe('10.00');
    });

    test('a negative floor allows an overdraft down to it', async () => {
      const ledger = await client.fundedLedger('1.00');
      await client.putAccount(ledger.id, 'wallet', { min_balance: '-5' });
      const res = await client.transfer(ledger.id, {
        from: 'wallet',
        to: 'source',
        amount: '6.00',
      });
      expect(res.status).toBe(201);
      const wallet = await client.getAccount(ledger.id, 'wallet');
      expect(wallet.body.balance).toBe('-5.00');
    });

    test('a frozen source is 409', async () => {
      const ledger = await client.fundedLedger();
      await client.putAccount(ledger.id, 'wallet', { status: 'frozen' });
      const res = await client.transfer(ledger.id, {
        from: 'wallet',
        to: 'source',
        amount: '1.00',
      });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('LEDGER_ACCOUNT_FROZEN');
    });

    test('an unknown account is 404', async () => {
      const ledger = await client.fundedLedger();
      const res = await client.transfer(ledger.id, {
        from: 'wallet',
        to: 'nobody',
        amount: '1.00',
      });
      expect(res.status).toBe(404);
    });

    test.each([
      ['zero', '0'],
      ['negative', '-1.00'],
      ['more decimals than the scale', '1.005'],
      ['a number', 1],
      ['not a decimal', '1e3'],
    ])('an amount that is %s is 400', async (_name, amount) => {
      const ledger = await client.fundedLedger();
      const res = await client.transfer(ledger.id, {
        from: 'wallet',
        to: 'source',
        amount,
      });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('from and to the same account is 400', async () => {
      const ledger = await client.fundedLedger();
      const res = await client.transfer(ledger.id, {
        from: 'wallet',
        to: 'wallet',
        amount: '1.00',
      });
      expect(res.status).toBe(400);
    });

    test('allow_below_min is not a field a request may send', async () => {
      const ledger = await client.fundedLedger('1.00');
      const res = await client.transfer(ledger.id, {
        from: 'wallet',
        to: 'source',
        amount: '5.00',
        allow_below_min: true,
      });
      expect(res.status).toBe(400);
      const wallet = await client.getAccount(ledger.id, 'wallet');
      expect(wallet.body.balance).toBe('1.00');
    });

    test('the same external_ref and values returns the original: 200', async () => {
      const ledger = await client.fundedLedger();
      const body = {
        from: 'wallet',
        to: 'source',
        amount: '2.00',
        external_ref: 'inv-1',
      };
      const first = await client.transfer(ledger.id, body);
      expect(first.status).toBe(201);
      const again = await client.transfer(ledger.id, body);
      expect(again.status).toBe(200);
      expect(again.body.id).toBe(first.body.id);
      const wallet = await client.getAccount(ledger.id, 'wallet');
      expect(wallet.body.balance).toBe('98.00');
    });

    test('the same external_ref with other values is 409', async () => {
      const ledger = await client.fundedLedger();
      await client.transfer(ledger.id, {
        from: 'wallet',
        to: 'source',
        amount: '2.00',
        external_ref: 'inv-2',
      });
      const res = await client.transfer(ledger.id, {
        from: 'wallet',
        to: 'source',
        amount: '3.00',
        external_ref: 'inv-2',
      });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('LEDGER_EXTERNAL_REF_CONFLICT');
    });

    test('an Idempotency-Key replays the transfer it wrote', async () => {
      const ledger = await client.fundedLedger();
      const send = (amount: string) => {
        return client
          .api()
          .post(`/api/v1/ledgers/${ledger.id}/transfers`)
          .set('Idempotency-Key', 'key-1')
          .send({ from: 'wallet', to: 'source', amount });
      };
      const first = await send('4.00');
      expect(first.status).toBe(201);
      const again = await send('4.00');
      expect(again.status).toBe(200);
      expect(again.body.id).toBe(first.body.id);
      const other = await send('5.00');
      expect(other.status).toBe(409);
      expect(other.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
      const wallet = await client.getAccount(ledger.id, 'wallet');
      expect(wallet.body.balance).toBe('96.00');
    });

    test('403 without the action', async () => {
      const ledger = await client.fundedLedger();
      const res = await authenticatedTestClient(readerToken)
        .post(`/api/v1/ledgers/${ledger.id}/transfers`)
        .send({ from: 'wallet', to: 'source', amount: '1.00' });
      expect(res.status).toBe(403);
    });
  });

  describe('POST /api/v1/ledgers/{ledger_id}/transfer-batches', () => {
    test('writes every transfer in order', async () => {
      const ledger = await client.fundedLedger('10.00');
      await client.account(ledger.id, 'shop');
      const res = await client
        .api()
        .post(`/api/v1/ledgers/${ledger.id}/transfer-batches`)
        .send({
          transfers: [
            { from: 'wallet', to: 'shop', amount: '10.00' },
            { from: 'shop', to: 'source', amount: '4.00' },
          ],
        });
      expect(res.status).toBe(201);
      expect(res.body.transfer_ids).toHaveLength(2);
      const written = await Promise.all(
        res.body.transfer_ids.map((id: string) => {
          return client
            .api()
            .get(`/api/v1/ledgers/${ledger.id}/transfers/${id}`);
        })
      );
      expect(
        written.map(({ body }) => {
          return [body.from, body.amount];
        })
      ).toEqual([
        ['wallet', '10.00'],
        ['shop', '4.00'],
      ]);
      const shop = await client.getAccount(ledger.id, 'shop');
      expect(shop.body.balance).toBe('6.00');
    });

    test('writes none when one is refused', async () => {
      const ledger = await client.fundedLedger('10.00');
      await client.account(ledger.id, 'shop');
      const res = await client
        .api()
        .post(`/api/v1/ledgers/${ledger.id}/transfer-batches`)
        .send({
          transfers: [
            { from: 'wallet', to: 'shop', amount: '6.00' },
            { from: 'wallet', to: 'shop', amount: '6.00' },
          ],
        });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('LEDGER_INSUFFICIENT_BALANCE');
      const wallet = await client.getAccount(ledger.id, 'wallet');
      expect(wallet.body.balance).toBe('10.00');
      const list = await client
        .api()
        .get(`/api/v1/ledgers/${ledger.id}/transfers`);
      expect(list.body.data).toHaveLength(1);
    });

    test('an Idempotency-Key replays the batch', async () => {
      const ledger = await client.fundedLedger('10.00');
      const send = () => {
        return client
          .api()
          .post(`/api/v1/ledgers/${ledger.id}/transfer-batches`)
          .set('Idempotency-Key', 'batch-1')
          .send({
            transfers: [
              { from: 'wallet', to: 'source', amount: '1.00' },
              { from: 'wallet', to: 'source', amount: '2.00' },
            ],
          });
      };
      const first = await send();
      expect(first.status).toBe(201);
      const again = await send();
      expect(again.status).toBe(200);
      expect(again.body.transfer_ids).toEqual(first.body.transfer_ids);
      const wallet = await client.getAccount(ledger.id, 'wallet');
      expect(wallet.body.balance).toBe('7.00');
    });

    test('an empty batch is 400', async () => {
      const ledger = await client.fundedLedger();
      const res = await client
        .api()
        .post(`/api/v1/ledgers/${ledger.id}/transfer-batches`)
        .send({ transfers: [] });
      expect(res.status).toBe(400);
    });
  });

  describe('GET /api/v1/ledgers/{ledger_id}/transfers', () => {
    test('lists newest first, narrowed by account', async () => {
      const ledger = await client.fundedLedger();
      await client.account(ledger.id, 'shop');
      const paid = await client.transfer(ledger.id, {
        from: 'wallet',
        to: 'shop',
        amount: '1.00',
      });
      const all = await client
        .api()
        .get(`/api/v1/ledgers/${ledger.id}/transfers`);
      expect(all.status).toBe(200);
      expect(all.body.data).toHaveLength(2);
      expect(all.body.data[0].id).toBe(paid.body.id);
      const shop = await client
        .api()
        .get(`/api/v1/ledgers/${ledger.id}/transfers`)
        .query({ account: 'shop' });
      expect(
        shop.body.data.map((t: { id: string }) => {
          return t.id;
        })
      ).toEqual([paid.body.id]);
    });
  });

  describe('GET /api/v1/ledgers/{ledger_id}/transfers/{transfer_id}', () => {
    test('returns the transfer', async () => {
      const ledger = await client.fundedLedger();
      const made = await client.transfer(ledger.id, {
        from: 'wallet',
        to: 'source',
        amount: '1.00',
      });
      const res = await client
        .api()
        .get(`/api/v1/ledgers/${ledger.id}/transfers/${made.body.id}`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual(made.body);
    });

    test('an unknown transfer is 404', async () => {
      const ledger = await client.fundedLedger();
      const res = await client
        .api()
        .get(`/api/v1/ledgers/${ledger.id}/transfers/ltr_missing`);
      expect(res.status).toBe(404);
    });
  });

  describe('POST /api/v1/ledgers/{ledger_id}/transfers/{transfer_id}/reverse', () => {
    test('writes the opposite transfer, once', async () => {
      const ledger = await client.fundedLedger();
      const made = await client.transfer(ledger.id, {
        from: 'wallet',
        to: 'source',
        amount: '3.00',
        metadata: { reason: 'refund' },
      });
      const path = `/api/v1/ledgers/${ledger.id}/transfers/${made.body.id}/reverse`;
      const res = await client.api().post(path).send({});
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        from: 'source',
        to: 'wallet',
        amount: '3.00',
        metadata: { reason: 'refund' },
        reverses_transfer_id: made.body.id,
      });
      const wallet = await client.getAccount(ledger.id, 'wallet');
      expect(wallet.body.balance).toBe('100.00');

      const again = await client.api().post(path).send({});
      expect(again.status).toBe(409);
      expect(again.body.error.code).toBe('LEDGER_TRANSFER_ALREADY_REVERSED');
      expect(again.body.error.meta.reversal_id).toBe(res.body.id);
    });

    test("respects the destination's floor", async () => {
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
      const res = await client
        .api()
        .post(`/api/v1/ledgers/${ledger.id}/transfers/${paid.body.id}/reverse`)
        .send({});
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('LEDGER_INSUFFICIENT_BALANCE');
    });
  });
});
