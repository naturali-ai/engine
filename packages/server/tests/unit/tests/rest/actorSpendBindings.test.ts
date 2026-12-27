import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { ledgerClient } from '../../fixtures/ledgers';
import { freshProjectAndAgent } from '../../fixtures/quotaSeed';
import {
  startStubChatProvider,
  type StubChatProvider,
  stubCompletion,
} from '../../fixtures/stubChatProvider';
import { authenticatedTestClient, testClient } from '../../testClient';

/**
 * An actor spend binding charges each actor's priced usage to its own account
 * in a project ledger, at `units_per_usd`, and refuses an actor's new turn its
 * account cannot pay. The stub provider reports one input and one output
 * token, each priced at 0.25 USD, so every turn costs 0.50 USD: 500.00
 * credits at 1000 credits per dollar.
 */

const MODEL = 'actor-spend-binding-model';

const ACTIONS = [
  'actor-spend-bindings:ListActorSpendBindings',
  'actor-spend-bindings:CreateActorSpendBinding',
  'actor-spend-bindings:GetActorSpendBinding',
  'actor-spend-bindings:UpdateActorSpendBinding',
  'actor-spend-bindings:DeleteActorSpendBinding',
];

type Tenant = {
  projectId: string;
  agentId: string;
  ledgerId: string;
  ledgers: ReturnType<typeof ledgerClient>;
};

describe('actor spend bindings', () => {
  let adminToken: string;
  let memberToken: string;
  let noPermToken: string;
  let memberProjectId: string;
  let stub: StubChatProvider;
  let seq = 0;
  /** Runs while the model answers: after admission, before the usage is metered. */
  let whileAnswering: (() => Promise<void>) | undefined;
  /** The model's answer; a plain reply when unset. */
  let answer:
    | ((request: {
        model?: string;
        messages?: Array<{ role?: string }>;
      }) => Record<string, unknown>)
    | undefined;

  const admin = () => {
    return authenticatedTestClient(adminToken);
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'actorspend',
      policyActions: [
        ...ACTIONS,
        'ledgers:CreateLedger',
        'ledgers:PutLedgerAccount',
      ],
    });
    adminToken = setup.adminToken;
    memberToken = setup.userToken;
    noPermToken = setup.noPermToken as string;
    memberProjectId = setup.projectId;
    stub = await startStubChatProvider({
      reply: async (request) => {
        await whileAnswering?.();
        return answer?.(request) ?? stubCompletion({ model: request.model });
      },
    });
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
  });

  /** A project with an agent on the stub, and a `credits` ledger holding `source` and `revenue`. */
  const tenant = async (): Promise<Tenant> => {
    seq += 1;
    const fresh = await freshProjectAndAgent({
      adminToken,
      name: `actorspend-tenant-${seq}`,
      baseUrl: stub.baseUrl,
      defaultModel: MODEL,
    });
    const ledgers = ledgerClient({
      token: adminToken,
      projectId: fresh.projectPublicId,
    });
    const ledger = await ledgers.createLedger({ unit: 'credits', scale: 2 });
    await ledgers.account(ledger.id, 'source', { min_balance: null });
    await ledgers.account(ledger.id, 'revenue', { min_balance: null });
    return {
      projectId: fresh.projectPublicId,
      agentId: fresh.agentPublicId,
      ledgerId: ledger.id,
      ledgers,
    };
  };

  const bindingBody = (args: {
    t: Pick<Tenant, 'projectId' | 'ledgerId'>;
    extra?: Record<string, unknown>;
  }) => {
    return {
      project_id: args.t.projectId,
      payer: { ledger_id: args.t.ledgerId },
      to: 'revenue',
      units_per_usd: '1000',
      ...args.extra,
    };
  };

  const bind = async (t: Tenant, extra?: Record<string, unknown>) => {
    const res = await admin()
      .post('/api/v1/actor-spend-bindings')
      .send(bindingBody({ t, extra }));
    expect(res.status).toBe(201);
    return res.body as { id: string };
  };

  /** An actor of the tenant's project, with an open session on its agent. */
  const actorWithSession = async (t: Tenant) => {
    const actor = await admin()
      .post('/api/v1/actors')
      .send({ project_id: t.projectId, name: `actor-${seq}` });
    expect(actor.status).toBe(201);
    const session = await admin()
      .post('/api/v1/sessions')
      .send({ agent_id: t.agentId, actor_id: actor.body.id });
    expect(session.status).toBe(201);
    return {
      actorId: actor.body.id as string,
      sessionId: session.body.id as string,
      key: `actor:${actor.body.id}`,
    };
  };

  /** Opens the actor's account with `funds` credits over a floor of 0. */
  const fund = async (args: { t: Tenant; key: string; funds?: string }) => {
    await args.t.ledgers.account(args.t.ledgerId, args.key);
    if (!args.funds) return;
    const res = await args.t.ledgers.transfer(args.t.ledgerId, {
      from: 'source',
      to: args.key,
      amount: args.funds,
    });
    expect(res.status).toBe(201);
  };

  const turn = async (sessionId: string) => {
    const message = await admin()
      .post(`/api/v1/sessions/${sessionId}/messages`)
      .send({ message: 'hello' });
    expect(message.status).toBe(201);
    return admin()
      .post(`/api/v1/sessions/${sessionId}/generate?wait=true`)
      .send({});
  };

  const balanceOf = async (t: Tenant, key: string): Promise<string> => {
    const res = await t.ledgers.getAccount(t.ledgerId, key);
    expect(res.status).toBe(200);
    return res.body.balance;
  };

  describe('POST /api/v1/actor-spend-bindings', () => {
    test('a project member creates the binding', async () => {
      const ledgers = ledgerClient({
        token: memberToken,
        projectId: memberProjectId,
      });
      const ledger = await ledgers.createLedger({ unit: 'credits', scale: 2 });
      await ledgers.account(ledger.id, 'revenue', { min_balance: null });

      const res = await authenticatedTestClient(memberToken)
        .post('/api/v1/actor-spend-bindings')
        .send(
          bindingBody({
            t: { projectId: memberProjectId, ledgerId: ledger.id },
            extra: { refuse_at: 'below_floor', description: 'credits' },
          })
        );
      expect(res.status).toBe(201);
      expect(res.body).toEqual({
        id: expect.stringMatching(/^asb_/),
        srn: `srn:project/${memberProjectId}/actor_spend_binding/${res.body.id}`,
        project_id: memberProjectId,
        payer: { ledger_id: ledger.id, key: 'actor:{actor_id}' },
        to: 'revenue',
        units_per_usd: '1000',
        refuse_at: 'below_floor',
        description: 'credits',
        created_at: expect.any(String),
        updated_at: expect.any(String),
      });
    });

    test('401 without a credential', async () => {
      const res = await testClient
        .post('/api/v1/actor-spend-bindings')
        .send({});
      expect(res.status).toBe(401);
    });

    test('403 for a caller without the action', async () => {
      const res = await authenticatedTestClient(noPermToken)
        .post('/api/v1/actor-spend-bindings')
        .send(
          bindingBody({
            t: { projectId: memberProjectId, ledgerId: 'ldg_V1StGXR8Z5jdHi6B' },
          })
        );
      expect(res.status).toBe(403);
    });

    test('400 for a ledger of another project', async () => {
      const t = await tenant();
      const other = await tenant();
      const res = await admin()
        .post('/api/v1/actor-spend-bindings')
        .send(bindingBody({ t: { ...t, ledgerId: other.ledgerId } }));
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expect(res.body.error.meta).toMatchObject({ field: 'payer.ledger_id' });
    });

    test.each([
      ['an account the ledger does not hold', { to: 'missing' }, 'to'],
      ["an actor's account", { to: 'actor:act_V1StGXR8Z5jdHi6B' }, 'to'],
      ['a zero rate', { units_per_usd: '0' }, 'units_per_usd'],
      ['a negative rate', { units_per_usd: '-1' }, 'units_per_usd'],
      ['an unknown refuse_at', { refuse_at: 'never' }, 'refuse_at'],
    ])('400 for %s', async (_label, extra, field) => {
      const t = await tenant();
      const res = await admin()
        .post('/api/v1/actor-spend-bindings')
        .send(bindingBody({ t, extra }));
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expect(JSON.stringify(res.body.error)).toContain(field);
    });

    test('409 for a second binding of one project', async () => {
      const t = await tenant();
      await bind(t);
      const res = await admin()
        .post('/api/v1/actor-spend-bindings')
        .send(bindingBody({ t }));
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('ACTOR_SPEND_BINDING_CONFLICT');
    });
  });

  describe('GET, PATCH and DELETE /api/v1/actor-spend-bindings/{actor_spend_binding_id}', () => {
    test('reads, lists, updates and deletes a binding', async () => {
      const t = await tenant();
      const { id } = await bind(t);

      const got = await admin().get(`/api/v1/actor-spend-bindings/${id}`);
      expect(got.status).toBe(200);
      expect(got.body).toMatchObject({ id, refuse_at: 'at_floor' });

      const listed = await admin().get(
        `/api/v1/actor-spend-bindings?project_id=${t.projectId}`
      );
      expect(listed.status).toBe(200);
      expect(
        listed.body.data.map((row: { id: string }) => {
          return row.id;
        })
      ).toEqual([id]);

      await t.ledgers.account(t.ledgerId, 'fees', { min_balance: null });
      const patched = await admin()
        .patch(`/api/v1/actor-spend-bindings/${id}`)
        .send({ to: 'fees', units_per_usd: '0.5', refuse_at: 'below_floor' });
      expect(patched.status).toBe(200);
      expect(patched.body).toMatchObject({
        to: 'fees',
        units_per_usd: '0.5',
        refuse_at: 'below_floor',
      });

      const deleted = await admin().delete(
        `/api/v1/actor-spend-bindings/${id}`
      );
      expect(deleted.status).toBe(204);
      const gone = await admin().get(`/api/v1/actor-spend-bindings/${id}`);
      expect(gone.status).toBe(404);
    });

    test('401 without a credential', async () => {
      const res = await testClient.get(
        '/api/v1/actor-spend-bindings/asb_V1StGXR8Z5jdHi6B'
      );
      expect(res.status).toBe(401);
    });

    test('a caller outside the project reads 404 and is refused a write', async () => {
      const t = await tenant();
      const { id } = await bind(t);
      const read = await authenticatedTestClient(noPermToken).get(
        `/api/v1/actor-spend-bindings/${id}`
      );
      expect(read.status).toBe(404);
      const write = await authenticatedTestClient(noPermToken)
        .patch(`/api/v1/actor-spend-bindings/${id}`)
        .send({ description: 'x' });
      expect(write.status).toBe(404);
      const list = await authenticatedTestClient(noPermToken).get(
        `/api/v1/actor-spend-bindings?project_id=${t.projectId}`
      );
      expect(list.status).toBe(403);
    });

    test('400 for a payer on update', async () => {
      const t = await tenant();
      const { id } = await bind(t);
      const res = await admin()
        .patch(`/api/v1/actor-spend-bindings/${id}`)
        .send({ payer: { ledger_id: t.ledgerId } });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });
  });

  describe('charging and refusing an actor', () => {
    test("a turn is charged to its actor's account at units_per_usd", async () => {
      const t = await tenant();
      await bind(t);
      const alice = await actorWithSession(t);
      await fund({ t, key: alice.key, funds: '1000.00' });

      const res = await turn(alice.sessionId);
      expect(res.status).toBe(200);

      expect(await balanceOf(t, alice.key)).toBe('500.00');
      expect(await balanceOf(t, 'revenue')).toBe('500.00');
      const entries = await t.ledgers
        .api()
        .get(`/api/v1/ledgers/${t.ledgerId}/accounts/${alice.key}/entries`);
      const charge = entries.body.data.find((entry: { direction: string }) => {
        return entry.direction === 'debit';
      });
      expect(charge).toMatchObject({
        amount: '500.00',
        counterparty: 'revenue',
        external_ref: expect.stringMatching(/^ue_/),
        metadata: {
          project_id: t.projectId,
          actor_id: alice.actorId,
          units_per_usd: '1000',
          usage_event_id: charge.external_ref,
        },
      });
    });

    test('each actor pays only its own usage', async () => {
      const t = await tenant();
      await bind(t);
      const alice = await actorWithSession(t);
      const bob = await actorWithSession(t);
      await fund({ t, key: alice.key, funds: '1000.00' });
      await fund({ t, key: bob.key, funds: '1000.00' });

      expect((await turn(alice.sessionId)).status).toBe(200);

      expect(await balanceOf(t, alice.key)).toBe('500.00');
      expect(await balanceOf(t, bob.key)).toBe('1000.00');
    });

    test('a turn with no actor is neither charged nor refused', async () => {
      const t = await tenant();
      await bind(t);
      const res = await admin()
        .post(`/api/v1/agents/${t.agentId}/generate?wait=true`)
        .send({ messages: [{ role: 'user', content: 'hello' }] });
      expect(res.status).toBe(200);
      expect(await balanceOf(t, 'revenue')).toBe('0.00');
    });

    test('at_floor refuses a new turn once the account is at its floor', async () => {
      const t = await tenant();
      await bind(t);
      const alice = await actorWithSession(t);
      await fund({ t, key: alice.key });

      const res = await turn(alice.sessionId);
      expect(res.status).toBe(402);
      expect(res.body.error.code).toBe('ACTOR_SPEND_UNPAYABLE');
      expect(res.body.error.meta).toMatchObject({
        actor_id: alice.actorId,
        account_key: alice.key,
        balance: '0.00',
        min_balance: '0.00',
      });
    });

    test('a running turn completes below the floor, and the next is refused', async () => {
      const t = await tenant();
      await bind(t);
      const alice = await actorWithSession(t);
      await fund({ t, key: alice.key, funds: '100.00' });

      expect((await turn(alice.sessionId)).status).toBe(200);
      expect(await balanceOf(t, alice.key)).toBe('-400.00');

      const next = await turn(alice.sessionId);
      expect(next.status).toBe(402);
      expect(next.body.error.code).toBe('ACTOR_SPEND_UNPAYABLE');
    });

    test('below_floor admits a turn at the floor', async () => {
      const t = await tenant();
      await bind(t, { refuse_at: 'below_floor' });
      const alice = await actorWithSession(t);
      await fund({ t, key: alice.key });

      expect((await turn(alice.sessionId)).status).toBe(200);
      expect(await balanceOf(t, alice.key)).toBe('-500.00');
    });

    test('an actor with no account is refused', async () => {
      const t = await tenant();
      await bind(t);
      const alice = await actorWithSession(t);

      const res = await turn(alice.sessionId);
      expect(res.status).toBe(402);
      expect(res.body.error.code).toBe('ACTOR_SPEND_UNPAYABLE');
      expect(res.body.error.meta).toMatchObject({
        actor_id: alice.actorId,
        balance: null,
        min_balance: null,
      });
    });

    test('a frozen account is refused; an unbounded one never is', async () => {
      const t = await tenant();
      await bind(t);
      const alice = await actorWithSession(t);
      const bob = await actorWithSession(t);
      await t.ledgers.account(t.ledgerId, alice.key, { status: 'frozen' });
      await t.ledgers.account(t.ledgerId, bob.key, { min_balance: null });

      expect((await turn(alice.sessionId)).status).toBe(402);
      expect((await turn(bob.sessionId)).status).toBe(200);
      expect(await balanceOf(t, bob.key)).toBe('-500.00');
    });

    test('a charge its account refuses mid-turn keeps the turn and writes no entry', async () => {
      const t = await tenant();
      await bind(t);
      const alice = await actorWithSession(t);
      await fund({ t, key: alice.key, funds: '1000.00' });
      const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
      let frozen: number | undefined;
      whileAnswering = async () => {
        const res = await t.ledgers.putAccount(t.ledgerId, alice.key, {
          status: 'frozen',
        });
        frozen = res.status;
      };
      try {
        expect((await turn(alice.sessionId)).status).toBe(200);
        expect(logged).toHaveBeenCalledWith(
          expect.stringMatching(
            /^chargeActorUsageEvent: usage event ue_\S+ not charged$/
          ),
          expect.anything()
        );
      } finally {
        whileAnswering = undefined;
        logged.mockRestore();
      }

      expect(frozen).toBe(200);
      expect(await balanceOf(t, alice.key)).toBe('1000.00');
      expect(await balanceOf(t, 'revenue')).toBe('0.00');
    });

    test('an ingest run for an actor at its floor is refused before it embeds', async () => {
      const t = await tenant();
      await bind(t);
      const alice = await actorWithSession(t);
      await fund({ t, key: alice.key });
      const file = await admin()
        .post('/api/v1/files/upload')
        .attach('file', Buffer.from('alpha beta gamma'), {
          filename: `actor-spend-${seq}.txt`,
          contentType: 'text/plain',
        })
        .field('project_id', t.projectId);
      expect(file.status).toBe(201);

      const res = await admin()
        .post('/api/v1/documents/ingest?wait=true')
        .send({
          project_id: t.projectId,
          file_id: file.body.id,
          actor_id: alice.actorId,
        });
      expect(res.status).toBe(402);
      expect(res.body.error.code).toBe('ACTOR_SPEND_UNPAYABLE');
      expect(res.body.error.meta).toMatchObject({
        actor_id: alice.actorId,
        account_key: alice.key,
      });
    });

    test('an ingest with no actor is not refused by the actor binding', async () => {
      const t = await tenant();
      await bind(t);
      const file = await admin()
        .post('/api/v1/files/upload')
        .attach('file', Buffer.from('alpha beta gamma'), {
          filename: `actor-spend-none-${seq}.txt`,
          contentType: 'text/plain',
        })
        .field('project_id', t.projectId);
      expect(file.status).toBe(201);

      const res = await admin()
        .post('/api/v1/documents/ingest?wait=true')
        .send({ project_id: t.projectId, file_id: file.body.id });
      expect(res.status).toBe(201);
    });

    test('a tool call of a running turn is refused once its actor cannot pay', async () => {
      const t = await tenant();
      await bind(t);
      const alice = await actorWithSession(t);
      await fund({ t, key: alice.key, funds: '1000.00' });
      let toolHits = 0;
      const server = http.createServer((req, res) => {
        toolHits += 1;
        req.resume();
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"ok":true}');
        });
      });
      await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', resolve);
      });
      const { port } = server.address() as AddressInfo;
      const toolName = `charged_${seq}`;
      const tool = await admin()
        .post('/api/v1/tools')
        .send({
          project_id: t.projectId,
          name: toolName,
          type: 'http',
          parameters: { type: 'object', properties: {} },
          execute: { url: `http://127.0.0.1:${port}/hook`, method: 'POST' },
        });
      expect(tool.status).toBe(201);
      const bound = await admin()
        .patch(`/api/v1/agents/${t.agentId}`)
        .send({ tool_bindings: [{ tool_id: tool.body.id }] });
      expect(bound.status).toBe(200);
      const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
      answer = (request) => {
        const answered = (request.messages ?? []).some((message) => {
          return message.role === 'tool';
        });
        return answered
          ? stubCompletion({ model: request.model })
          : stubCompletion({
              model: request.model,
              toolCalls: [{ id: 'call_1', name: toolName, arguments: '{}' }],
            });
      };
      whileAnswering = async () => {
        whileAnswering = undefined;
        await t.ledgers.putAccount(t.ledgerId, alice.key, {
          status: 'frozen',
        });
      };
      try {
        expect((await turn(alice.sessionId)).status).toBe(200);
      } finally {
        answer = undefined;
        whileAnswering = undefined;
        logged.mockRestore();
        await new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
        });
      }

      expect(toolHits).toBe(0);
    });

    test('a project without a binding charges and refuses no actor', async () => {
      const t = await tenant();
      const alice = await actorWithSession(t);
      expect((await turn(alice.sessionId)).status).toBe(200);
      expect(await balanceOf(t, 'revenue')).toBe('0.00');
    });
  });

  describe('formations', () => {
    test('declares a binding on a declared ledger and tears it down', async () => {
      const t = await tenant();
      const template = {
        resources: {
          Credits: {
            type: 'ledger',
            properties: { name: `credits-${seq}`, unit: 'credits', scale: 2 },
          },
          Revenue: {
            type: 'ledger_account',
            properties: {
              ledger_id: { ref: 'Credits' },
              key: 'revenue',
              min_balance: null,
            },
          },
          Billing: {
            type: 'actor_spend_binding',
            depends_on: ['Revenue'],
            properties: {
              payer: { ledger_id: { ref: 'Credits' } },
              to: 'revenue',
              units_per_usd: '1000',
            },
          },
        },
      };
      const created = await admin()
        .post('/api/v1/formations')
        .send({
          project_id: t.projectId,
          name: `actor-spend-${seq}`,
          template,
        });
      expect(created.status).toBe(201);
      expect(created.body.error).toBeNull();
      const billing = created.body.resources.find(
        (resource: { logical_id: string }) => {
          return resource.logical_id === 'Billing';
        }
      );
      const read = await admin().get(
        `/api/v1/actor-spend-bindings/${billing.physical_resource_id}`
      );
      expect(read.status).toBe(200);
      expect(read.body).toMatchObject({
        project_id: t.projectId,
        to: 'revenue',
        units_per_usd: '1000',
      });

      const deleted = await admin().delete(
        `/api/v1/formations/${created.body.id}`
      );
      expect(deleted.status).toBe(200);
      const gone = await admin().get(
        `/api/v1/actor-spend-bindings/${billing.physical_resource_id}`
      );
      expect(gone.status).toBe(404);
    });
  });
});
