import crypto from 'node:crypto';

import {
  parseIamRegistrationConfig,
  registerIamRegistrations,
  unregisterIamRegistrations,
} from 'src/lib/iamRegistrations';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient } from '../../testClient';

/**
 * A deployment's own action on a group, asked by a request serving an actor:
 * the actor's role in the group the check names decides, beside the request's
 * own policies.
 */

const AUDIENCE = 'https://api.example.com';
const BUY = 'passes:BuyPass';
const GIFT = 'passes:GiftPass';

const REGISTRATIONS = parseIamRegistrationConfig({
  config: {
    types: [],
    modules: [
      {
        module: 'passes',
        resource_types: ['actor_group', 'project'],
        actions: [{ action: BUY }, { action: GIFT }],
      },
    ],
  },
  source: 'test',
});

describe("A deployment's action on an actor group", () => {
  let setup: Awaited<ReturnType<typeof setupProjectWithUsers>>;
  let tokenPolicy: string;
  let buyPolicy: string;
  const savedKey = process.env.TOOL_ASSERTION_PRIVATE_KEY;
  const savedAudience = process.env.ACTOR_TOKEN_AUDIENCE;

  const admin = () => {
    return authenticatedTestClient(setup.adminToken);
  };

  const created = async (path: string, body: object): Promise<string> => {
    const res = await admin().post(`/api/v1/${path}`).send(body);
    expect(res.status).toBe(201);
    return res.body.id;
  };

  const createPolicy = (statement: object) => {
    return created('policies', { document: { statement: [statement] } });
  };

  const createActor = () => {
    return created('actors', { project_id: setup.projectId, name: 'person' });
  };

  const createGroup = (body: object = {}) => {
    return created('actor-groups', {
      project_id: setup.projectId,
      name: 'Acme',
      ...body,
    });
  };

  const join = async (args: { group: string; role: string }) => {
    const actor = await createActor();
    const res = await admin()
      .put(`/api/v1/actor-groups/${args.group}/members/${actor}`)
      .send({ role: args.role });
    expect(res.status).toBe(200);
    return actor;
  };

  const asActor = async (args: {
    actor: string;
    group?: string;
    policy?: string;
  }) => {
    const res = await admin()
      .post('/api/v1/actor-tokens')
      .send({
        actor_id: args.actor,
        audience: AUDIENCE,
        policy_ids: [args.policy ?? tokenPolicy],
        ...(args.group ? { actor_group_id: args.group } : {}),
      });
    expect(res.status).toBe(201);
    return authenticatedTestClient(res.body.access_token);
  };

  type Client = ReturnType<typeof authenticatedTestClient>;

  const allows = async (args: {
    client: Client;
    group?: string;
    action?: string;
    resource?: string;
  }): Promise<boolean> => {
    const res = await args.client.post('/api/v1/iam/check').send({
      action: args.action ?? BUY,
      resource:
        args.resource ??
        `srn:project/${setup.projectId}/actor_group/${args.group}`,
    });
    expect(res.status).toBe(200);
    return res.body.allowed;
  };

  const patchGroup = async (group: string, body: object) => {
    const res = await admin().patch(`/api/v1/actor-groups/${group}`).send(body);
    expect(res.status).toBe(200);
    return res.body;
  };

  beforeAll(async () => {
    process.env.ACTOR_TOKEN_AUDIENCE = AUDIENCE;
    process.env.TOOL_ASSERTION_PRIVATE_KEY = crypto
      .generateKeyPairSync('ed25519')
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    registerIamRegistrations({ registrations: REGISTRATIONS });
    setup = await setupProjectWithUsers({
      prefix: 'grouproles',
      policyActions: ['actor-groups:*'],
    });
    tokenPolicy = await createPolicy({
      effect: 'Allow',
      action: ['passes:*', 'actor-groups:*'],
    });
    buyPolicy = await createPolicy({ effect: 'Allow', action: [BUY] });
  });

  afterAll(() => {
    unregisterIamRegistrations({ modules: ['passes'], types: [] });
    if (savedKey === undefined) delete process.env.TOOL_ASSERTION_PRIVATE_KEY;
    else process.env.TOOL_ASSERTION_PRIVATE_KEY = savedKey;
    if (savedAudience === undefined) delete process.env.ACTOR_TOKEN_AUDIENCE;
    else process.env.ACTOR_TOKEN_AUDIENCE = savedAudience;
  });

  test('an admin is allowed, a member is not, nor is an outsider', async () => {
    const group = await createGroup();
    const lead = await asActor({ actor: await join({ group, role: 'admin' }) });
    const member = await asActor({
      actor: await join({ group, role: 'member' }),
    });
    const outsider = await asActor({ actor: await createActor() });

    expect(await allows({ client: lead, group })).toBe(true);
    expect(await allows({ client: member, group })).toBe(false);
    expect(await allows({ client: outsider, group })).toBe(false);
  });

  test("the group's member policies grant a member what they name, read live", async () => {
    const group = await createGroup({ member_policy_ids: [buyPolicy] });
    const actor = await join({ group, role: 'member' });
    const member = await asActor({ actor });

    expect(await allows({ client: member, group })).toBe(true);
    expect(await allows({ client: member, group, action: GIFT })).toBe(false);

    const cleared = await patchGroup(group, { member_policy_ids: null });
    expect(cleared.member_policy_ids).toEqual([]);
    expect(await allows({ client: member, group })).toBe(false);

    await patchGroup(group, { member_policy_ids: [buyPolicy] });
    expect(await allows({ client: member, group })).toBe(true);
    await admin().delete(`/api/v1/actor-groups/${group}/members/${actor}`);
    expect(await allows({ client: member, group })).toBe(false);
  });

  test('a member policy grants only on the resource it names', async () => {
    const actor = await createActor();
    const named = await createPolicy({
      effect: 'Allow',
      action: [BUY],
      resource: [`srn:project/${setup.projectId}/actor_group/agrp_other`],
    });
    const group = await createGroup({ member_policy_ids: [named] });
    await admin()
      .put(`/api/v1/actor-groups/${group}/members/${actor}`)
      .send({ role: 'member' });

    expect(await allows({ client: await asActor({ actor }), group })).toBe(
      false
    );
  });

  test('the role read is the one in the group named, not the one acted in', async () => {
    const mine = await createGroup();
    const theirs = await createGroup();
    const actor = await join({ group: mine, role: 'admin' });
    await admin()
      .put(`/api/v1/actor-groups/${theirs}/members/${actor}`)
      .send({ role: 'member' });

    const acting = await asActor({ actor, group: mine });
    expect(await allows({ client: acting, group: mine })).toBe(true);
    expect(await allows({ client: acting, group: theirs })).toBe(false);
    const elsewhere = await asActor({ actor, group: theirs });
    expect(await allows({ client: elsewhere, group: mine })).toBe(true);
  });

  test("neither role adds to the request's own policies", async () => {
    const group = await createGroup({ member_policy_ids: [buyPolicy] });
    const policy = await createPolicy({ effect: 'Allow', action: [GIFT] });
    for (const role of ['admin', 'member']) {
      const actor = await join({ group, role });
      const client = await asActor({ actor, policy });
      expect(await allows({ client, group })).toBe(false);
    }
  });

  test('an actor holds the action on no group it does not name', async () => {
    const group = await createGroup();
    const lead = await asActor({ actor: await join({ group, role: 'admin' }) });
    const everyGroup = `srn:project/${setup.projectId}/actor_group`;

    expect(await allows({ client: lead, resource: everyGroup })).toBe(false);
    // The same action on another type has no role to read.
    expect(
      await allows({
        client: lead,
        resource: `srn:project/${setup.projectId}`,
      })
    ).toBe(true);
  });

  test('a request serving no actor is held to its own policies alone', async () => {
    const group = await createGroup();

    expect(await allows({ client: admin(), group })).toBe(true);
    const plain = authenticatedTestClient(setup.userToken);
    expect(await allows({ client: plain, group })).toBe(false);
  });

  test("member policies never grant the group's own management", async () => {
    const manage = await createPolicy({
      effect: 'Allow',
      action: ['actor-groups:*'],
    });
    const group = await createGroup({ member_policy_ids: [manage] });
    const actor = await join({ group, role: 'member' });
    const member = await asActor({ actor });
    const path = `/api/v1/actor-groups/${group}`;

    for (const res of [
      await member.patch(path).send({ name: 'Mine' }),
      await member.delete(path),
      await member.put(`${path}/members/${actor}`).send({ role: 'admin' }),
    ]) {
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('ACTOR_GROUP_ADMIN_REQUIRED');
    }
  });

  test('no request serving an actor sets the member policies', async () => {
    const group = await createGroup();
    const lead = await asActor({ actor: await join({ group, role: 'admin' }) });

    for (const res of [
      await lead
        .patch(`/api/v1/actor-groups/${group}`)
        .send({ member_policy_ids: [buyPolicy] }),
      await lead.post('/api/v1/actor-groups').send({
        project_id: setup.projectId,
        name: 'Mine',
        member_policy_ids: [],
      }),
    ]) {
      expect(res.status).toBe(403);
      expect(res.body.error).toMatchObject({
        code: 'ACTOR_GROUP_POLICIES_FORBIDDEN',
        meta: { field: 'member_policy_ids' },
      });
    }
  });

  test('member_policy_ids name policies the writer holds, kept while named', async () => {
    const notHeld = await authenticatedTestClient(setup.userToken)
      .post('/api/v1/actor-groups')
      .send({
        project_id: setup.projectId,
        name: 'x',
        member_policy_ids: [buyPolicy],
      });
    expect(notHeld.status).toBe(403);
    expect(notHeld.body.error.code).toBe('POLICY_GRANT_NOT_HELD');

    const malformed = await admin()
      .post('/api/v1/actor-groups')
      .send({
        project_id: setup.projectId,
        name: 'x',
        member_policy_ids: [''],
      });
    expect(malformed.status).toBe(400);
    expect(malformed.body.error.message).toMatch(/^member_policy_ids/);

    const named = await createPolicy({ effect: 'Allow', action: [BUY] });
    const group = await createGroup({ member_policy_ids: [named] });
    const refused = await admin().delete(`/api/v1/policies/${named}`);
    expect(refused.status).toBe(409);
    await patchGroup(group, { member_policy_ids: [] });
    const deleted = await admin().delete(`/api/v1/policies/${named}`);
    expect(deleted.status).toBe(204);
  });
});
