import crypto from 'node:crypto';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { ledgerClient } from '../../fixtures/ledgers';
import { authenticatedTestClient, loginAs } from '../../testClient';

/**
 * A ledger and its accounts are declarable; an account's physical id is
 * `<ledger_id>/<key>` and its formation checks name the account's own SRN.
 */
describe('Formations — ledgers and ledger accounts', () => {
  let setup: { adminToken: string; projectId: string };
  let seq = 0;

  const unique = (prefix: string) => {
    seq += 1;
    return `${prefix}-${seq}-${crypto.randomUUID().slice(0, 8)}`;
  };

  const admin = () => {
    return authenticatedTestClient(setup.adminToken);
  };

  const ledgerTemplate = (args: {
    name: string;
    unit?: string;
    account?: Record<string, unknown>;
  }) => {
    return {
      resources: {
        Credits: {
          type: 'ledger',
          properties: { name: args.name, unit: args.unit ?? 'BRL', scale: 2 },
        },
        Wallet: {
          type: 'ledger_account',
          properties: {
            ledger_id: { ref: 'Credits' },
            key: 'actor:act_wallet',
            ...args.account,
          },
        },
      },
    };
  };

  const deploy = async (args: { token?: string; template: unknown }) => {
    return authenticatedTestClient(args.token ?? setup.adminToken)
      .post('/api/v1/formations')
      .send({
        project_id: setup.projectId,
        name: unique('ledger-formation'),
        template: args.template,
      });
  };

  const physicalIds = (body: {
    resources: Array<{ logical_id: string; physical_resource_id: string }>;
  }) => {
    return Object.fromEntries(
      body.resources.map((resource) => {
        return [resource.logical_id, resource.physical_resource_id];
      })
    );
  };

  beforeAll(async () => {
    setup = await setupProjectWithUsers({
      prefix: 'formationledgers',
      policyActions: [],
    });
  }, 60_000);

  test('deploys a ledger and an account, reads them back and tears them down', async () => {
    const template = ledgerTemplate({
      name: unique('credits'),
      account: { min_balance: '5.00', metadata: { tier: 'pro' } },
    });
    const created = await deploy({ template });
    expect(created.status).toBe(201);
    expect(created.body.error).toBeNull();
    const ids = physicalIds(created.body);
    expect(ids.Wallet).toBe(`${ids.Credits}/actor:act_wallet`);

    const account = await admin().get(
      `/api/v1/ledgers/${ids.Credits}/accounts/actor:act_wallet`
    );
    expect(account.status).toBe(200);
    expect(account.body).toMatchObject({
      key: 'actor:act_wallet',
      min_balance: '5.00',
      status: 'active',
      metadata: { tier: 'pro' },
      srn: expect.stringMatching(
        new RegExp(`/ledger/${ids.Credits}/ledger_account/actor:act_wallet$`)
      ),
    });

    const plan = await admin().post('/api/v1/formations/plan').send({
      project_id: setup.projectId,
      formation_id: created.body.id,
      template,
    });
    expect(plan.status).toBe(200);
    const actions = plan.body.changes.map((change: { action: string }) => {
      return change.action;
    });
    expect(actions).toEqual(['no_change', 'no_change']);

    const deleted = await admin().delete(
      `/api/v1/formations/${created.body.id}`
    );
    expect(deleted.status).toBe(200);
    const gone = await admin().get(`/api/v1/ledgers/${ids.Credits}`);
    expect(gone.status).toBe(404);
  });

  test('updates an account in place', async () => {
    const name = unique('credits');
    const created = await deploy({ template: ledgerTemplate({ name }) });
    expect(created.status).toBe(201);
    const ids = physicalIds(created.body);

    const updated = await admin()
      .put(`/api/v1/formations/${created.body.id}`)
      .send({
        template: ledgerTemplate({
          name,
          account: { min_balance: '-10.00', status: 'frozen' },
        }),
      });
    expect(updated.status).toBe(200);
    expect(updated.body.error).toBeNull();
    const account = await admin().get(
      `/api/v1/ledgers/${ids.Credits}/accounts/actor:act_wallet`
    );
    expect(account.body).toMatchObject({
      min_balance: '-10.00',
      status: 'frozen',
    });
  });

  test('refuses a change of key', async () => {
    const name = unique('credits');
    const created = await deploy({ template: ledgerTemplate({ name }) });
    expect(created.status).toBe(201);

    const updated = await admin()
      .put(`/api/v1/formations/${created.body.id}`)
      .send({
        template: ledgerTemplate({ name, account: { key: 'actor:other' } }),
      });
    expect(updated.body.status).toBe('failed');
    expect(updated.body.error.message).toMatch(
      /ledger_id and key are immutable/
    );
  });

  test('an account whose ledger is gone reads as drift and tears down', async () => {
    const accountOnly = (ledgerId: string) => {
      return {
        resources: {
          Account: {
            type: 'ledger_account',
            properties: { ledger_id: ledgerId, key: 'orphan' },
          },
        },
      };
    };
    const ledger = await ledgerClient({
      token: setup.adminToken,
      projectId: setup.projectId,
    }).createLedger();
    const created = await deploy({ template: accountOnly(ledger.id) });
    expect(created.status).toBe(201);
    const removed = await admin().delete(`/api/v1/ledgers/${ledger.id}`);
    expect(removed.status).toBe(204);

    const plan = await admin()
      .post('/api/v1/formations/plan')
      .send({
        project_id: setup.projectId,
        formation_id: created.body.id,
        template: accountOnly(ledger.id),
      });
    expect(plan.status).toBe(200);
    expect(plan.body.changes[0]).toMatchObject({
      action: 'no_change',
      drifted: true,
      diff: { current: null },
    });
    const deleted = await admin().delete(
      `/api/v1/formations/${created.body.id}`
    );
    expect(deleted.status).toBe(200);
  });

  test('refuses a change of unit', async () => {
    const name = unique('credits');
    const created = await deploy({ template: ledgerTemplate({ name }) });
    expect(created.status).toBe(201);
    const ids = physicalIds(created.body);

    const updated = await admin()
      .put(`/api/v1/formations/${created.body.id}`)
      .send({ template: ledgerTemplate({ name, unit: 'USD' }) });
    expect(updated.body.status).toBe('failed');
    expect(updated.body.error.message).toMatch(/unit is immutable/);
    const ledger = await admin().get(`/api/v1/ledgers/${ids.Credits}`);
    expect(ledger.body.unit).toBe('BRL');
  });

  test('refuses to remove an account a transfer names', async () => {
    const name = unique('credits');
    const created = await deploy({ template: ledgerTemplate({ name }) });
    expect(created.status).toBe(201);
    const ids = physicalIds(created.body);
    const client = ledgerClient({
      token: setup.adminToken,
      projectId: setup.projectId,
    });
    await client.account(ids.Credits, 'source', { min_balance: null });
    const funded = await client.transfer(ids.Credits, {
      from: 'source',
      to: 'actor:act_wallet',
      amount: '1.00',
    });
    expect(funded.status).toBe(201);

    const deleted = await admin().delete(
      `/api/v1/formations/${created.body.id}`
    );
    expect(deleted.body.status).not.toBe('deleted');
    const account = await admin().get(
      `/api/v1/ledgers/${ids.Credits}/accounts/actor:act_wallet`
    );
    expect(account.status).toBe(200);
    expect(account.body.balance).toBe('1.00');
  });

  test('validate refuses a min_balance that is not a decimal string', async () => {
    const res = await admin()
      .post('/api/v1/formations/validate')
      .send({
        template: ledgerTemplate({
          name: unique('credits'),
          account: { min_balance: 'ten' },
        }),
      });
    expect(res.status).toBe(200);
    expect(res.body.valid).toBe(false);
    expect(res.body.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: 'resources.Wallet.properties.min_balance',
        }),
      ])
    );
  });

  test('checks an account create on the account the template names', async () => {
    const ledger = await ledgerClient({
      token: setup.adminToken,
      projectId: setup.projectId,
    }).createLedger();
    const srn = `srn:project/${setup.projectId}/ledger/${ledger.id}/ledger_account`;
    const policy = await admin()
      .post('/api/v1/policies')
      .send({
        document: {
          statement: [
            { effect: 'Allow', action: ['formations:*'], resource: ['*'] },
            {
              effect: 'Allow',
              action: ['ledgers:PutLedgerAccount', 'ledgers:GetLedgerAccount'],
              resource: [`${srn}/allowed`],
            },
          ],
        },
      });
    expect(policy.status).toBe(201);
    const username = unique('formationledgeruser').replace(/-/g, '');
    const user = await admin()
      .post('/api/v1/users')
      .send({ username, password: `${username}pass` });
    expect(user.status).toBe(201);
    const attached = await admin()
      .put(`/api/v1/users/${user.body.id}/policies`)
      .send({ policy_ids: [policy.body.id] });
    expect(attached.status).toBe(204);
    const token = await loginAs(username, `${username}pass`);
    const accountTemplate = (key: string) => {
      return {
        resources: {
          Account: {
            type: 'ledger_account',
            properties: { ledger_id: ledger.id, key },
          },
        },
      };
    };

    const allowed = await deploy({
      token,
      template: accountTemplate('allowed'),
    });
    expect(allowed.status).toBe(201);
    const refused = await deploy({ token, template: accountTemplate('other') });
    expect(refused.status).toBe(403);
    const missing = await admin().get(
      `/api/v1/ledgers/${ledger.id}/accounts/other`
    );
    expect(missing.status).toBe(404);
  });
});
