import crypto from 'node:crypto';

import {
  type AgentToolTurn,
  startAgentToolTurn,
} from '../../fixtures/agentToolTurn';
import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { ledgerClient } from '../../fixtures/ledgers';
import { authenticatedTestClient, loginAs } from '../../testClient';

/**
 * Each account is its own SRN, `…/ledger/<ledger>/ledger_account/<key>`, and
 * every account check carries `ledgers:AccountKey`, so a policy grants reads
 * or transfers per account, and an actor token binds it to its own account
 * with `actor:${iam:ActorId}`.
 */

const AUDIENCE = 'https://api.example.com';

const ACCOUNT_ACTIONS = [
  'ledgers:GetLedgerAccount',
  'ledgers:GetLedgerAccountEntries',
  'ledgers:GetLedgerAccountStatement',
  'ledgers:CreateLedgerTransfer',
];

describe('Ledger account access', () => {
  let setup: { adminToken: string; projectId: string };
  let admin: ReturnType<typeof ledgerClient>;
  let seq = 0;
  const savedKey = process.env.TOOL_ASSERTION_PRIVATE_KEY;
  const savedAudience = process.env.ACTOR_TOKEN_AUDIENCE;

  const unique = (prefix: string): string => {
    seq += 1;
    return `${prefix}${seq}${crypto.randomUUID().slice(0, 8)}`;
  };

  const createPolicy = async (statement: Record<string, unknown>[]) => {
    const res = await authenticatedTestClient(setup.adminToken)
      .post('/api/v1/policies')
      .send({ document: { statement } });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const userWith = async (policyId: string): Promise<string> => {
    const username = unique('ledgeruser');
    const password = `${username}pass`;
    const user = await authenticatedTestClient(setup.adminToken)
      .post('/api/v1/users')
      .send({ username, password });
    expect(user.status).toBe(201);
    const attached = await authenticatedTestClient(setup.adminToken)
      .put(`/api/v1/users/${user.body.id}/policies`)
      .send({ policy_ids: [policyId] });
    expect(attached.status).toBe(204);
    return loginAs(username, password);
  };

  /** A ledger with `alice` and `bob`, each holding 10.00 from `source`. */
  const twoAccounts = async (aliceKey = 'alice', bobKey = 'bob') => {
    const ledger = await admin.createLedger();
    await admin.account(ledger.id, 'source', { min_balance: null });
    for (const key of [aliceKey, bobKey]) {
      await admin.account(ledger.id, key);
      const funded = await admin.transfer(ledger.id, {
        from: 'source',
        to: key,
        amount: '10.00',
      });
      expect(funded.status).toBe(201);
    }
    return ledger;
  };

  beforeAll(async () => {
    process.env.ACTOR_TOKEN_AUDIENCE = AUDIENCE;
    process.env.TOOL_ASSERTION_PRIVATE_KEY = crypto
      .generateKeyPairSync('ed25519')
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    setup = await setupProjectWithUsers({
      prefix: 'ledgeraccess',
      policyActions: [],
    });
    admin = ledgerClient({
      token: setup.adminToken,
      projectId: setup.projectId,
    });
  }, 60_000);

  afterAll(() => {
    if (savedKey === undefined) delete process.env.TOOL_ASSERTION_PRIVATE_KEY;
    else process.env.TOOL_ASSERTION_PRIVATE_KEY = savedKey;
    if (savedAudience === undefined) delete process.env.ACTOR_TOKEN_AUDIENCE;
    else process.env.ACTOR_TOKEN_AUDIENCE = savedAudience;
  });

  describe('a policy on one account', () => {
    let ledgerId: string;
    let token: string;

    beforeAll(async () => {
      ledgerId = (await twoAccounts()).id;
      token = await userWith(
        await createPolicy([
          {
            effect: 'Allow',
            action: ACCOUNT_ACTIONS,
            resource: [
              `srn:project/${setup.projectId}/ledger/${ledgerId}/ledger_account/alice`,
            ],
          },
        ])
      );
    });

    test('reads that account', async () => {
      const res = await authenticatedTestClient(token).get(
        `/api/v1/ledgers/${ledgerId}/accounts/alice`
      );
      expect(res.status).toBe(200);
      expect(res.body.balance).toBe('10.00');
    });

    test('reads another account as absent', async () => {
      const res = await authenticatedTestClient(token).get(
        `/api/v1/ledgers/${ledgerId}/accounts/bob/entries`
      );
      expect(res.status).toBe(404);
    });

    test('transfers from that account', async () => {
      const res = await authenticatedTestClient(token)
        .post(`/api/v1/ledgers/${ledgerId}/transfers`)
        .send({ from: 'alice', to: 'bob', amount: '1.00' });
      expect(res.status).toBe(201);
    });

    test('is refused a transfer from another account', async () => {
      const before = await admin.getAccount(ledgerId, 'bob');
      const res = await authenticatedTestClient(token)
        .post(`/api/v1/ledgers/${ledgerId}/transfers`)
        .send({ from: 'bob', to: 'alice', amount: '1.00' });
      expect(res.status).toBe(403);
      const bob = await admin.getAccount(ledgerId, 'bob');
      expect(bob.body.balance).toBe(before.body.balance);
    });

    test('is refused a batch with one transfer from another account', async () => {
      const res = await authenticatedTestClient(token)
        .post(`/api/v1/ledgers/${ledgerId}/transfer-batches`)
        .send({
          transfers: [
            { from: 'alice', to: 'bob', amount: '1.00' },
            { from: 'bob', to: 'alice', amount: '1.00' },
          ],
        });
      expect(res.status).toBe(403);
    });
  });

  describe('POST /api/v1/iam/check on an account', () => {
    let ledgerId: string;
    let token: string;

    const check = (key: string, keys?: Record<string, string>) => {
      return authenticatedTestClient(token)
        .post('/api/v1/iam/check')
        .send({
          action: 'ledgers:CreateLedgerTransfer',
          resource: `srn:project/${setup.projectId}/ledger/${ledgerId}/ledger_account/${key}`,
          ...(keys ? { context: { keys } } : {}),
        });
    };

    beforeAll(async () => {
      ledgerId = (await admin.createLedger()).id;
      token = await userWith(
        await createPolicy([
          {
            effect: 'Allow',
            action: ['ledgers:CreateLedgerTransfer'],
            resource: [
              `srn:project/${setup.projectId}/ledger/${ledgerId}/ledger_account`,
            ],
            condition: { StringEquals: { 'ledgers:AccountKey': 'sales' } },
          },
        ])
      );
    });

    test("answers as the route does on the account's key, sent no keys", async () => {
      const sales = await check('sales');
      expect(sales.status).toBe(200);
      expect(sales.body.allowed).toBe(true);
      const other = await check('treasury');
      expect(other.status).toBe(200);
      expect(other.body.allowed).toBe(false);
    });

    test("a sent key never overrides the one the account's name gives", async () => {
      const res = await check('treasury', { 'ledgers:AccountKey': 'sales' });
      expect(res.status).toBe(200);
      expect(res.body.allowed).toBe(false);
    });
  });

  describe('an actor token bound to its own account', () => {
    let ledgerId: string;
    let tokenX: string;
    let keyX: string;
    let keyY: string;

    beforeAll(async () => {
      const actor = async () => {
        const res = await authenticatedTestClient(setup.adminToken)
          .post('/api/v1/actors')
          .send({ project_id: setup.projectId, name: unique('actor') });
        expect(res.status).toBe(201);
        return res.body.id as string;
      };
      const actorX = await actor();
      const actorY = await actor();
      keyX = `actor:${actorX}`;
      keyY = `actor:${actorY}`;
      ledgerId = (await twoAccounts(keyX, keyY)).id;
      const policyId = await createPolicy([
        {
          effect: 'Allow',
          action: ACCOUNT_ACTIONS,
          condition: {
            StringEquals: { 'ledgers:AccountKey': 'actor:${iam:ActorId}' },
          },
        },
      ]);
      const minted = await authenticatedTestClient(setup.adminToken)
        .post('/api/v1/actor-tokens')
        .send({ actor_id: actorX, audience: AUDIENCE, policy_ids: [policyId] });
      expect(minted.status).toBe(201);
      tokenX = minted.body.access_token;
    });

    test('reads its own account', async () => {
      const res = await authenticatedTestClient(tokenX).get(
        `/api/v1/ledgers/${ledgerId}/accounts/${keyX}`
      );
      expect(res.status).toBe(200);
      expect(res.body.key).toBe(keyX);
    });

    test("reads another actor's account as absent", async () => {
      const res = await authenticatedTestClient(tokenX).get(
        `/api/v1/ledgers/${ledgerId}/accounts/${keyY}`
      );
      expect(res.status).toBe(404);
    });

    test('pays from its own account', async () => {
      const res = await authenticatedTestClient(tokenX)
        .post(`/api/v1/ledgers/${ledgerId}/transfers`)
        .send({ from: keyX, to: keyY, amount: '2.00' });
      expect(res.status).toBe(201);
    });

    test("is refused a transfer from another actor's account", async () => {
      const res = await authenticatedTestClient(tokenX)
        .post(`/api/v1/ledgers/${ledgerId}/transfers`)
        .send({ from: keyY, to: keyX, amount: '2.00' });
      expect(res.status).toBe(403);
    });
  });

  describe('builtin tools pinned to the served actor', () => {
    let turn: AgentToolTurn;
    let ledgerId: string;
    let toolName: string;
    let agentId: string;
    let actorA: string;
    let actorB: string;

    beforeAll(async () => {
      turn = await startAgentToolTurn({ prefix: 'ledgertools' });
      const ledgers = ledgerClient({
        token: turn.adminToken,
        projectId: turn.projectId,
      });
      const actor = async () => {
        const res = await turn
          .api()
          .post('/api/v1/actors')
          .send({ project_id: turn.projectId, name: turn.unique('actor') });
        expect(res.status).toBe(201);
        return res.body.id as string;
      };
      actorA = await actor();
      actorB = await actor();
      const ledger = await ledgers.createLedger();
      ledgerId = ledger.id;
      await ledgers.account(ledgerId, 'source', { min_balance: null });
      await ledgers.account(ledgerId, 'platform', { min_balance: null });
      for (const actorId of [actorA, actorB]) {
        await ledgers.account(ledgerId, `actor:${actorId}`);
        const funded = await ledgers.transfer(ledgerId, {
          from: 'source',
          to: `actor:${actorId}`,
          amount: '5.00',
        });
        expect(funded.status).toBe(201);
      }
      const tool = await turn.createTool({
        type: 'builtin',
        execute: undefined,
        parameters: undefined,
        actions: [
          'get-ledger-account',
          'list-ledger-account-entries',
          'create-ledger-transfer',
        ],
        preset_parameters: { ledger_id: ledgerId },
        preset_parameters_by_action: {
          'get-ledger-account': { key: 'actor:{{context:actor_id}}' },
          'list-ledger-account-entries': { key: 'actor:{{context:actor_id}}' },
          'create-ledger-transfer': { from: 'actor:{{context:actor_id}}' },
        },
      });
      toolName = tool.name;
      agentId = await turn.createAgent({
        tool_bindings: [{ tool_id: tool.id }],
      });
    });

    afterAll(async () => {
      await turn.close();
    });

    const call = async (args: {
      action: string;
      args: Record<string, unknown>;
    }): Promise<Record<string, unknown>> => {
      const session = await turn
        .api()
        .post('/api/v1/sessions')
        .send({ agent_id: agentId, actor_id: actorA });
      expect(session.status).toBe(201);
      const message = await turn
        .api()
        .post(`/api/v1/sessions/${session.body.id}/messages`)
        .send({
          message: JSON.stringify({
            calls: [{ name: `${toolName}_${args.action}`, args: args.args }],
          }),
        });
      expect(message.status).toBe(201);
      const generated = await turn
        .api()
        .post(`/api/v1/sessions/${session.body.id}/generate?wait=true`)
        .send({});
      expect(generated.status).toBe(200);
      return JSON.parse(generated.body.content ?? '[]')[0];
    };

    test("get-ledger-account reads the served actor's account", async () => {
      const result = await call({
        action: 'get-ledger-account',
        args: { key: `actor:${actorB}` },
      });
      expect(result.key).toBe(`actor:${actorA}`);
    });

    test("create-ledger-transfer pays from the served actor's account", async () => {
      const result = await call({
        action: 'create-ledger-transfer',
        args: { from: `actor:${actorB}`, to: 'platform', amount: '1.00' },
      });
      expect(result).toMatchObject({ from: `actor:${actorA}`, amount: '1.00' });
    });

    test("list-ledger-account-entries lists the served actor's entries", async () => {
      const result = await call({
        action: 'list-ledger-account-entries',
        args: {},
      });
      const data = result.data as Array<{ counterparty: string }>;
      expect(data.length).toBeGreaterThan(0);
    });
  });
});
