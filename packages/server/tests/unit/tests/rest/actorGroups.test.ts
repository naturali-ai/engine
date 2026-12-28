import crypto from 'node:crypto';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient, testClient } from '../../testClient';

/**
 * An actor group: actors of one project acting together, each `admin` or
 * `member`. A request serving an actor reaches its own groups only, and
 * changes one only as its admin.
 */

const AUDIENCE = 'https://api.example.com';

describe('Actor groups', () => {
  let setup: Awaited<ReturnType<typeof setupProjectWithUsers>>;
  let memberPolicy: string;
  let policyId: string;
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

  const createActor = (projectId = setup.projectId) => {
    return created('actors', { project_id: projectId, name: 'person' });
  };

  const createGroup = (body: object = {}) => {
    return created('actor-groups', {
      project_id: setup.projectId,
      name: 'Acme',
      ...body,
    });
  };

  const putMember = (args: { group: string; actor: string; role: string }) => {
    return admin()
      .put(`/api/v1/actor-groups/${args.group}/members/${args.actor}`)
      .send({ role: args.role });
  };

  const asActor = async (actorId: string) => {
    const res = await admin()
      .post('/api/v1/actor-tokens')
      .send({
        actor_id: actorId,
        audience: AUDIENCE,
        policy_ids: [memberPolicy],
      });
    expect(res.status).toBe(201);
    return authenticatedTestClient(res.body.access_token);
  };

  beforeAll(async () => {
    process.env.ACTOR_TOKEN_AUDIENCE = AUDIENCE;
    process.env.TOOL_ASSERTION_PRIVATE_KEY = crypto
      .generateKeyPairSync('ed25519')
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    setup = await setupProjectWithUsers({
      prefix: 'actorgroups',
      policyActions: ['actor-groups:*'],
      createOtherProject: true,
    });
    memberPolicy = await created('policies', {
      document: {
        statement: [{ effect: 'Allow', action: ['actor-groups:*'] }],
      },
    });
    policyId = await created('policies', {
      document: { statement: [{ effect: 'Allow', action: ['agents:*'] }] },
    });
  });

  afterAll(() => {
    if (savedKey === undefined) delete process.env.TOOL_ASSERTION_PRIVATE_KEY;
    else process.env.TOOL_ASSERTION_PRIVATE_KEY = savedKey;
    if (savedAudience === undefined) delete process.env.ACTOR_TOKEN_AUDIENCE;
    else process.env.ACTOR_TOKEN_AUDIENCE = savedAudience;
  });

  describe('the resource', () => {
    test('creates, reads, updates, lists and deletes a group', async () => {
      const res = await authenticatedTestClient(setup.userToken)
        .post('/api/v1/actor-groups')
        .send({ project_id: setup.projectId, name: 'Acme' });

      expect(res.status).toBe(201);
      const { id } = res.body;
      expect(res.body).toMatchObject({
        id: expect.stringMatching(/^agrp_/),
        srn: `srn:project/${setup.projectId}/actor_group/${id}`,
        project_id: setup.projectId,
        name: 'Acme',
        policy_ids: [],
      });

      const read = await admin().get(`/api/v1/actor-groups/${id}`);
      expect(read.status).toBe(200);
      expect(read.body).toEqual(res.body);

      const updated = await admin()
        .patch(`/api/v1/actor-groups/${id}`)
        .send({ name: 'Acme Ltd', policy_ids: [policyId] });
      expect(updated.status).toBe(200);
      expect(updated.body).toMatchObject({
        name: 'Acme Ltd',
        policy_ids: [policyId],
      });

      const cleared = await admin()
        .patch(`/api/v1/actor-groups/${id}`)
        .send({ policy_ids: null });
      expect(cleared.body.policy_ids).toEqual([]);

      const list = await admin().get(
        `/api/v1/actor-groups?project_id=${setup.projectId}`
      );
      expect(list.status).toBe(200);
      expect(
        list.body.data.map((group: { id: string }) => {
          return group.id;
        })
      ).toContain(id);

      const deleted = await admin().delete(`/api/v1/actor-groups/${id}`);
      expect(deleted.status).toBe(204);
      const gone = await admin().get(`/api/v1/actor-groups/${id}`);
      expect(gone.status).toBe(404);
    });

    test('without a credential every route is 401', async () => {
      const id = await createGroup();
      const actor = await createActor();
      const member = `/api/v1/actor-groups/${id}/members/${actor}`;

      const statuses = [
        await testClient.get('/api/v1/actor-groups'),
        await testClient.post('/api/v1/actor-groups').send({ name: 'x' }),
        await testClient.get(`/api/v1/actor-groups/${id}`),
        await testClient.patch(`/api/v1/actor-groups/${id}`).send({}),
        await testClient.delete(`/api/v1/actor-groups/${id}`),
        await testClient.get(`/api/v1/actor-groups/${id}/members`),
        await testClient.put(member).send({ role: 'member' }),
        await testClient.delete(member),
      ].map((res) => {
        return res.status;
      });

      expect(new Set(statuses)).toEqual(new Set([401]));
    });

    test('a caller without the permission is refused', async () => {
      const id = await createGroup();
      const actor = await createActor();
      const client = authenticatedTestClient(setup.noPermToken!);

      const create = await client
        .post('/api/v1/actor-groups')
        .send({ project_id: setup.projectId, name: 'x' });
      expect(create.status).toBe(403);

      const read = await client.get(`/api/v1/actor-groups/${id}`);
      expect(read.status).toBe(404);

      const readOnly = await created('policies', {
        document: {
          statement: [
            {
              effect: 'Allow',
              action: [
                'actor-groups:GetActorGroup',
                'actor-groups:ListActorGroupMembers',
              ],
            },
          ],
        },
      });
      const key = await admin()
        .post('/api/v1/api-keys')
        .send({
          name: 'reader',
          project_id: setup.projectId,
          policy_ids: [readOnly],
        });
      const reader = authenticatedTestClient(key.body.key);
      expect((await reader.get(`/api/v1/actor-groups/${id}`)).status).toBe(200);
      const writes = [
        await reader.patch(`/api/v1/actor-groups/${id}`).send({ name: 'x' }),
        await reader.delete(`/api/v1/actor-groups/${id}`),
        await reader
          .put(`/api/v1/actor-groups/${id}/members/${actor}`)
          .send({ role: 'member' }),
        await reader.delete(`/api/v1/actor-groups/${id}/members/${actor}`),
      ];
      for (const write of writes) {
        expect(write.status).toBe(403);
        expect(write.body.error.code).toBe('FORBIDDEN');
      }
    });

    test('policy_ids name policies the group may carry and the writer holds', async () => {
      const unknown = await admin()
        .post('/api/v1/actor-groups')
        .send({
          project_id: setup.projectId,
          name: 'x',
          policy_ids: ['pol_unknown'],
        });
      expect(unknown.status).toBe(400);
      expect(unknown.body.error.code).toBe('POLICY_NOT_FOUND');

      const notHeld = await authenticatedTestClient(setup.userToken)
        .post('/api/v1/actor-groups')
        .send({
          project_id: setup.projectId,
          name: 'x',
          policy_ids: [policyId],
        });
      expect(notHeld.status).toBe(403);
      expect(notHeld.body.error.code).toBe('POLICY_GRANT_NOT_HELD');
    });

    test('a policy a group names is not deleted', async () => {
      const named = await created('policies', {
        document: { statement: [{ effect: 'Allow', action: ['agents:*'] }] },
      });
      const id = await createGroup({ policy_ids: [named] });

      const refused = await admin().delete(`/api/v1/policies/${named}`);
      expect(refused.status).toBe(409);

      await admin().delete(`/api/v1/actor-groups/${id}`);
      const deleted = await admin().delete(`/api/v1/policies/${named}`);
      expect(deleted.status).toBe(204);
    });
  });

  describe('members', () => {
    test('a member is added, changes role and is removed', async () => {
      const group = await createGroup();
      const actor = await createActor();

      const added = await putMember({ group, actor, role: 'member' });
      expect(added.status).toBe(200);
      expect(added.body).toMatchObject({
        actor_group_id: group,
        actor_id: actor,
        role: 'member',
      });

      const promoted = await putMember({ group, actor, role: 'admin' });
      expect(promoted.body.role).toBe('admin');

      const list = await admin().get(`/api/v1/actor-groups/${group}/members`);
      expect(list.status).toBe(200);
      expect(list.body.data).toEqual([promoted.body]);

      const removed = await admin().delete(
        `/api/v1/actor-groups/${group}/members/${actor}`
      );
      expect(removed.status).toBe(204);
      const again = await admin().delete(
        `/api/v1/actor-groups/${group}/members/${actor}`
      );
      expect(again.status).toBe(404);
    });

    test('an actor belongs to any number of groups, listed by actor_id', async () => {
      const [first, second, other] = [
        await createGroup(),
        await createGroup(),
        await createGroup(),
      ];
      const actor = await createActor();
      await putMember({ group: first, actor, role: 'admin' });
      await putMember({ group: second, actor, role: 'member' });

      const list = await admin().get(`/api/v1/actor-groups?actor_id=${actor}`);

      const ids = list.body.data.map((group: { id: string }) => {
        return group.id;
      });
      expect(ids).toEqual([first, second]);
      expect(ids).not.toContain(other);

      const unknown = await admin().get(
        '/api/v1/actor-groups?actor_id=actor_unknown'
      );
      expect(unknown.body.data).toEqual([]);
    });

    test('refuses an actor of another project and an unknown role', async () => {
      const group = await createGroup();
      const foreign = await createActor(setup.otherProjectId!);

      const outside = await putMember({
        group,
        actor: foreign,
        role: 'member',
      });
      expect(outside.status).toBe(400);
      expect(outside.body.error.code).toBe('ACTOR_NOT_FOUND');

      const actor = await createActor();
      const role = await putMember({ group, actor, role: 'owner' });
      expect(role.status).toBe(400);
      expect(role.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('deleting an actor removes its memberships', async () => {
      const group = await createGroup();
      const actor = await createActor();
      await putMember({ group, actor, role: 'member' });

      expect((await admin().delete(`/api/v1/actors/${actor}`)).status).toBe(
        200
      );

      const list = await admin().get(`/api/v1/actor-groups/${group}/members`);
      expect(list.body.data).toEqual([]);
    });
  });

  describe('a request serving an actor', () => {
    test('reaches its own groups only', async () => {
      const actor = await createActor();
      const own = await createGroup();
      const other = await createGroup();
      await putMember({ group: own, actor, role: 'member' });
      const client = await asActor(actor);

      const list = await client.get('/api/v1/actor-groups');
      expect(list.status).toBe(200);
      expect(
        list.body.data.map((group: { id: string }) => {
          return group.id;
        })
      ).toEqual([own]);
      expect((await client.get(`/api/v1/actor-groups/${own}`)).status).toBe(
        200
      );
      expect((await client.get(`/api/v1/actor-groups/${other}`)).status).toBe(
        404
      );
      expect(
        (await client.get(`/api/v1/actor-groups/${other}/members`)).status
      ).toBe(404);
    });

    test('a member changes nothing, an admin manages the group', async () => {
      const [boss, person, guest] = [
        await createActor(),
        await createActor(),
        await createActor(),
      ];
      const group = await createGroup();
      await putMember({ group, actor: boss, role: 'admin' });
      await putMember({ group, actor: person, role: 'member' });
      const path = `/api/v1/actor-groups/${group}`;

      const member = await asActor(person);
      const refused = [
        await member.patch(path).send({ name: 'Mine' }),
        await member.delete(path),
        await member.put(`${path}/members/${guest}`).send({ role: 'member' }),
        await member.put(`${path}/members/${person}`).send({ role: 'admin' }),
        await member.delete(`${path}/members/${boss}`),
      ];
      for (const res of refused) {
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('ACTOR_GROUP_ADMIN_REQUIRED');
      }

      const manager = await asActor(boss);
      expect((await manager.patch(path).send({ name: 'Ours' })).status).toBe(
        200
      );
      const added = await manager
        .put(`${path}/members/${guest}`)
        .send({ role: 'member' });
      expect(added.status).toBe(200);
      const removed = await manager.delete(`${path}/members/${person}`);
      expect(removed.status).toBe(204);
      expect((await member.get(path)).status).toBe(404);
    });

    test('a member leaves by removing itself', async () => {
      const actor = await createActor();
      const group = await createGroup();
      await putMember({ group, actor, role: 'member' });

      const left = await (
        await asActor(actor)
      ).delete(`/api/v1/actor-groups/${group}/members/${actor}`);

      expect(left.status).toBe(204);
    });

    test('is the admin of a group it creates, and never sets its policies', async () => {
      const actor = await createActor();
      const client = await asActor(actor);

      const res = await client
        .post('/api/v1/actor-groups')
        .send({ project_id: setup.projectId, name: 'Mine' });
      expect(res.status).toBe(201);
      const members = await admin().get(
        `/api/v1/actor-groups/${res.body.id}/members`
      );
      expect(members.body.data).toEqual([
        expect.objectContaining({ actor_id: actor, role: 'admin' }),
      ]);

      const capped = await client
        .patch(`/api/v1/actor-groups/${res.body.id}`)
        .send({ policy_ids: [] });
      expect(capped.status).toBe(403);
      expect(capped.body.error.code).toBe('ACTOR_GROUP_POLICIES_FORBIDDEN');
      const createCapped = await client.post('/api/v1/actor-groups').send({
        project_id: setup.projectId,
        name: 'Mine',
        policy_ids: [memberPolicy],
      });
      expect(createCapped.status).toBe(403);
    });
  });
});
