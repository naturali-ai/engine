import { subjectOfRows } from 'src/lib/callSubject';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { ledgerClient } from '../../fixtures/ledgers';
import { freshProjectAndAgent } from '../../fixtures/quotaSeed';
import {
  startStubChatProvider,
  type StubChatProvider,
  stubCompletion,
} from '../../fixtures/stubChatProvider';
import { authenticatedTestClient } from '../../testClient';

/**
 * A call made in an actor group's context is paid from the group's account,
 * `actor_group:<id>`, whichever member made it, and refused at that account's
 * floor; a call in no group is paid from `actor:<id>`. Each turn costs 0.50
 * USD: 500.00 credits at 1000 credits per dollar.
 */

const MODEL = 'actor-group-spend-model';

type Tenant = {
  projectId: string;
  projectRowId: number;
  agentId: string;
  ledgerId: string;
  ledgers: ReturnType<typeof ledgerClient>;
};

describe('actor spend bindings and actor groups', () => {
  let adminToken: string;
  let stub: StubChatProvider;
  let seq = 0;

  const admin = () => {
    return authenticatedTestClient(adminToken);
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'groupspend',
      policyActions: [],
      createNoPermUser: false,
    });
    adminToken = setup.adminToken;
    stub = await startStubChatProvider({
      reply: (request) => {
        return stubCompletion({ model: request.model });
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

  const created = async (path: string, body: object): Promise<string> => {
    const res = await admin().post(`/api/v1/${path}`).send(body);
    expect(res.status).toBe(201);
    return res.body.id;
  };

  /** A project whose binding charges its end users into `revenue`. */
  const tenant = async (): Promise<Tenant> => {
    seq += 1;
    const fresh = await freshProjectAndAgent({
      adminToken,
      name: `groupspend-tenant-${seq}`,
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
    await created('actor-spend-bindings', {
      project_id: fresh.projectPublicId,
      payer: { ledger_id: ledger.id },
      to: 'revenue',
      units_per_usd: '1000',
    });
    return {
      projectId: fresh.projectPublicId,
      projectRowId: fresh.projectInternalId,
      agentId: fresh.agentPublicId,
      ledgerId: ledger.id,
      ledgers,
    };
  };

  const createActor = (t: Tenant) => {
    return created('actors', { project_id: t.projectId, name: 'person' });
  };

  const createGroup = async (t: Tenant, members: string[]) => {
    const group = await created('actor-groups', {
      project_id: t.projectId,
      name: 'clinic',
    });
    for (const actor of members) {
      const res = await admin()
        .put(`/api/v1/actor-groups/${group}/members/${actor}`)
        .send({ role: 'member' });
      expect(res.status).toBe(200);
    }
    return group;
  };

  /** Opens the account with `funds` credits over a floor of 0. */
  const fund = async (t: Tenant, key: string, funds?: string) => {
    await t.ledgers.account(t.ledgerId, key);
    if (!funds) return;
    const res = await t.ledgers.transfer(t.ledgerId, {
      from: 'source',
      to: key,
      amount: funds,
    });
    expect(res.status).toBe(201);
  };

  const balanceOf = async (t: Tenant, key: string): Promise<string> => {
    const res = await t.ledgers.getAccount(t.ledgerId, key);
    expect(res.status).toBe(200);
    return res.body.balance;
  };

  /** One turn of `actor`, in `group` when given, in a session of its own. */
  const turn = async (t: Tenant, args: { actor: string; group?: string }) => {
    const session = await created('sessions', {
      agent_id: t.agentId,
      actor_id: args.actor,
      ...(args.group ? { actor_group_id: args.group } : {}),
    });
    await created(`sessions/${session}/messages`, { message: 'hello' });
    return admin()
      .post(`/api/v1/sessions/${session}/generate?wait=true`)
      .send({});
  };

  test("the group's account pays for every member, and no member's does", async () => {
    const t = await tenant();
    const [ana, bia] = [await createActor(t), await createActor(t)];
    const group = await createGroup(t, [ana, bia]);
    await fund(t, `actor_group:${group}`, '1500.00');
    await fund(t, `actor:${ana}`, '1000.00');

    // Bia has no account of their own: the group pays, so none is needed.
    expect((await turn(t, { actor: ana, group })).status).toBe(200);
    expect((await turn(t, { actor: bia, group })).status).toBe(200);

    expect(await balanceOf(t, `actor_group:${group}`)).toBe('500.00');
    expect(await balanceOf(t, `actor:${ana}`)).toBe('1000.00');
    expect(await balanceOf(t, 'revenue')).toBe('1000.00');
  });

  test('a charge names the member who spent and the group that paid', async () => {
    const t = await tenant();
    const ana = await createActor(t);
    const group = await createGroup(t, [ana]);
    await fund(t, `actor_group:${group}`, '1000.00');
    expect((await turn(t, { actor: ana, group })).status).toBe(200);

    const entries = await t.ledgers
      .api()
      .get(
        `/api/v1/ledgers/${t.ledgerId}/accounts/actor_group:${group}/entries`
      );
    const charge = entries.body.data.find((entry: { direction: string }) => {
      return entry.direction === 'debit';
    });
    expect(charge).toMatchObject({
      amount: '500.00',
      metadata: { actor_id: ana, actor_group_id: group },
    });
  });

  test("a group at its floor is refused, whatever its member's account holds", async () => {
    const t = await tenant();
    const ana = await createActor(t);
    const group = await createGroup(t, [ana]);
    await fund(t, `actor_group:${group}`);
    await fund(t, `actor:${ana}`, '1000.00');

    const res = await turn(t, { actor: ana, group });
    expect(res.status).toBe(402);
    expect(res.body.error.code).toBe('ACTOR_SPEND_UNPAYABLE');
    expect(res.body.error.message).toContain(group);
    expect(res.body.error.meta).toMatchObject({
      actor_id: ana,
      actor_group_id: group,
      account_key: `actor_group:${group}`,
      balance: '0.00',
      min_balance: '0.00',
    });
    expect(await balanceOf(t, `actor:${ana}`)).toBe('1000.00');
  });

  test('a group with no account is refused', async () => {
    const t = await tenant();
    const ana = await createActor(t);
    const group = await createGroup(t, [ana]);
    await fund(t, `actor:${ana}`, '1000.00');

    const res = await turn(t, { actor: ana, group });
    expect(res.status).toBe(402);
    expect(res.body.error.meta).toMatchObject({
      account_key: `actor_group:${group}`,
      balance: null,
    });
  });

  test('a call in no group is paid by the actor, though it is in one', async () => {
    const t = await tenant();
    const ana = await createActor(t);
    const group = await createGroup(t, [ana]);
    await fund(t, `actor_group:${group}`, '1000.00');
    await fund(t, `actor:${ana}`, '500.00');

    expect((await turn(t, { actor: ana })).status).toBe(200);
    expect(await balanceOf(t, `actor:${ana}`)).toBe('0.00');
    expect(await balanceOf(t, `actor_group:${group}`)).toBe('1000.00');

    const refused = await turn(t, { actor: ana });
    expect(refused.status).toBe(402);
    expect(refused.body.error.meta).toMatchObject({
      actor_group_id: null,
      account_key: `actor:${ana}`,
    });
  });

  test('a member of two groups spends from the group each call is in', async () => {
    const t = await tenant();
    const ana = await createActor(t);
    const one = await createGroup(t, [ana]);
    const two = await createGroup(t, [ana]);
    await fund(t, `actor_group:${one}`, '500.00');
    await fund(t, `actor_group:${two}`, '1000.00');

    expect((await turn(t, { actor: ana, group: one })).status).toBe(200);
    expect((await turn(t, { actor: ana, group: one })).status).toBe(402);
    expect((await turn(t, { actor: ana, group: two })).status).toBe(200);

    expect(await balanceOf(t, `actor_group:${one}`)).toBe('0.00');
    expect(await balanceOf(t, `actor_group:${two}`)).toBe('500.00');
  });

  test('work of a group whose actor is gone is still paid by the group', async () => {
    const t = await tenant();
    const group = await createGroup(t, []);
    const subject = await subjectOfRows({
      projectId: t.projectRowId,
      agentId: null,
      actorId: null,
      actorGroupPublicId: group,
    });
    expect(subject.payer).toEqual({
      type: 'actor_group',
      publicId: group,
      accountKey: `actor_group:${group}`,
    });
  });

  test("a binding credits no group's account", async () => {
    const t = await tenant();
    const listed = await admin().get(
      `/api/v1/actor-spend-bindings?project_id=${t.projectId}`
    );
    const group = await createGroup(t, []);
    await fund(t, `actor_group:${group}`);
    const res = await admin()
      .patch(`/api/v1/actor-spend-bindings/${listed.body.data[0].id}`)
      .send({ to: `actor_group:${group}` });
    expect(res.status).toBe(400);
    expect(res.body.error.meta).toMatchObject({ field: 'to' });
  });
});
