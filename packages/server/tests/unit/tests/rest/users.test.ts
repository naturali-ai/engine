import bcrypt from 'bcryptjs';
import { db } from 'src/db';
import { readBcryptRounds } from 'src/lib/bcryptRounds';

import { authenticatedTestClient, loginAs, testClient } from '../../testClient';

describe('POST /api/v1/users/bootstrap', () => {
  test('should create the first admin user and return 201', async () => {
    const response = await testClient
      .post('/api/v1/users/bootstrap')
      .send({ username: 'admin', password: 'supersecret' });

    expect(response.status).toBe(201);
    expect(response.body.id).toBeDefined();
    expect(response.body.username).toBe('admin');
    expect(response.body.role).toBe('admin');
    expect(response.body.password).toBeUndefined();
  });

  test('should return 409 if a user already exists', async () => {
    await testClient
      .post('/api/v1/users/bootstrap')
      .send({ username: 'admin', password: 'supersecret' });

    const response = await testClient
      .post('/api/v1/users/bootstrap')
      .send({ username: 'admin2', password: 'anotherpassword' });

    expect(response.status).toBe(409);
  });

  test('answers 400 VALIDATION_FAILED for an empty body', async () => {
    const response = await testClient.post('/api/v1/users/bootstrap').send({});

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('VALIDATION_FAILED');
    expect(response.body.error.meta.missing_fields).toEqual([
      'username',
      'password',
    ]);
  });
});

describe('POST /api/v1/users/login', () => {
  test('should return token and user data on valid credentials', async () => {
    const response = await testClient
      .post('/api/v1/users/login')
      .send({ username: 'admin', password: 'supersecret' });

    expect(response.status).toBe(200);
    expect(response.body.token).toBeDefined();
    expect(response.body.username).toBe('admin');
    expect(response.body.role).toBe('admin');
    expect(response.body.password).toBeUndefined();
  });

  test('should return 401 on invalid credentials', async () => {
    const response = await testClient
      .post('/api/v1/users/login')
      .send({ username: 'admin', password: 'wrongpassword' });

    expect(response.status).toBe(401);
  });

  test('should compare a hash for an unknown username before refusing', async () => {
    const compare = jest.spyOn(bcrypt, 'compare');

    const response = await testClient
      .post('/api/v1/users/login')
      .send({ username: 'no_such_user', password: 'whatever' });

    expect(response.status).toBe(401);
    expect(compare).toHaveBeenCalledTimes(1);
    expect(bcrypt.getRounds(compare.mock.calls[0][1])).toBe(readBcryptRounds());
    compare.mockRestore();
  });

  test.each([
    ['an empty body', {}, 'missing_fields'],
    ['no password', { username: 'admin' }, 'missing_fields'],
    ['no username', { password: 'supersecret' }, 'missing_fields'],
    ['a non-string username', { username: 1, password: 'x' }, 'invalid_fields'],
    [
      'a non-string password',
      { username: 'admin', password: {} },
      'invalid_fields',
    ],
  ])('answers 400 VALIDATION_FAILED for %s', async (_case, body, list) => {
    const response = await testClient.post('/api/v1/users/login').send(body);

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('VALIDATION_FAILED');
    expect(response.body.error.meta[list].length).toBeGreaterThan(0);
  });

  test('answers 400 VALIDATION_FAILED for an array body', async () => {
    const response = await testClient.post('/api/v1/users/login').send([]);

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('VALIDATION_FAILED');
  });
});

describe('GET /api/v1/users/me', () => {
  let adminToken: string;
  let userToken: string;

  beforeAll(async () => {
    adminToken = await loginAs('admin', 'supersecret');
    await authenticatedTestClient(adminToken)
      .post('/api/v1/users')
      .send({ username: 'me_user', password: 'mepass', role: 'user' });
    userToken = await loginAs('me_user', 'mepass');
  });

  test('authenticated admin gets own profile', async () => {
    const response =
      await authenticatedTestClient(adminToken).get('/api/v1/users/me');
    expect(response.status).toBe(200);
    expect(response.body.id).toBeDefined();
    expect(response.body.username).toBe('admin');
    expect(response.body.role).toBe('admin');
    expect(response.body.password).toBeUndefined();
  });

  test('authenticated regular user gets own profile', async () => {
    const response =
      await authenticatedTestClient(userToken).get('/api/v1/users/me');
    expect(response.status).toBe(200);
    expect(response.body.username).toBe('me_user');
    expect(response.body.role).toBe('user');
  });

  test('unauthenticated request returns 401', async () => {
    const response = await testClient.get('/api/v1/users/me');
    expect(response.status).toBe(401);
  });
});

describe('Admin user operations', () => {
  let adminToken: string;

  beforeAll(async () => {
    adminToken = await loginAs('admin', 'supersecret');
  });

  describe('POST /api/v1/users', () => {
    test('admin can create a regular user', async () => {
      const response = await authenticatedTestClient(adminToken)
        .post('/api/v1/users')
        .send({ username: 'alice', password: 'alicepass', role: 'user' });

      expect(response.status).toBe(201);
      expect(response.body.id).toBeDefined();
      expect(response.body.username).toBe('alice');
      expect(response.body.role).toBe('user');
      expect(response.body.password).toBeUndefined();
    });

    test('admin can create another admin', async () => {
      const response = await authenticatedTestClient(adminToken)
        .post('/api/v1/users')
        .send({ username: 'admin2', password: 'admin2pass', role: 'admin' });

      expect(response.status).toBe(201);
      expect(response.body.username).toBe('admin2');
      expect(response.body.role).toBe('admin');
    });

    test('unauthenticated request cannot create a user', async () => {
      const response = await testClient
        .post('/api/v1/users')
        .send({ username: 'hacker', password: 'pass' });

      expect(response.status).toBe(401);
    });

    test('non-admin user cannot create a user', async () => {
      const aliceToken = await loginAs('alice', 'alicepass');
      const response = await authenticatedTestClient(aliceToken)
        .post('/api/v1/users')
        .send({ username: 'bob', password: 'bobpass' });

      expect(response.status).toBe(403);
    });
  });

  describe('GET /api/v1/users', () => {
    test('admin can list users', async () => {
      const response =
        await authenticatedTestClient(adminToken).get('/api/v1/users');

      expect(response.status).toBe(200);
      expect(Array.isArray(response.body.data)).toBe(true);
      expect(
        response.body.data.some((u: { username: string }) => {
          return u.username === 'admin';
        })
      ).toBe(true);
    });

    test('unauthenticated request cannot list users', async () => {
      const response = await testClient.get('/api/v1/users');

      expect(response.status).toBe(401);
    });

    test('non-admin user cannot list users', async () => {
      const aliceToken = await loginAs('alice', 'alicepass');
      const response =
        await authenticatedTestClient(aliceToken).get('/api/v1/users');

      expect(response.status).toBe(403);
    });

    test('second admin can also list users', async () => {
      const admin2Token = await loginAs('admin2', 'admin2pass');
      const response =
        await authenticatedTestClient(admin2Token).get('/api/v1/users');

      expect(response.status).toBe(200);
      expect(Array.isArray(response.body.data)).toBe(true);
    });
  });

  describe('GET /api/v1/users/:id', () => {
    test('admin can get a user by id', async () => {
      const listRes =
        await authenticatedTestClient(adminToken).get('/api/v1/users');
      const alice = listRes.body.data.find((u: { username: string }) => {
        return u.username === 'alice';
      });

      const response = await authenticatedTestClient(adminToken).get(
        `/api/v1/users/${alice.id}`
      );

      expect(response.status).toBe(200);
      expect(response.body.username).toBe('alice');
    });

    test('should return 404 for unknown user id', async () => {
      const response = await authenticatedTestClient(adminToken).get(
        '/api/v1/users/usr_nonexistent12345'
      );

      expect(response.status).toBe(404);
    });

    test('unauthenticated request cannot get a user', async () => {
      const listRes =
        await authenticatedTestClient(adminToken).get('/api/v1/users');
      const alice = listRes.body.data.find((u: { username: string }) => {
        return u.username === 'alice';
      });

      const response = await testClient.get(`/api/v1/users/${alice.id}`);

      expect(response.status).toBe(401);
    });

    test('non-admin user cannot get another user', async () => {
      const aliceToken = await loginAs('alice', 'alicepass');
      const listRes =
        await authenticatedTestClient(adminToken).get('/api/v1/users');
      const admin = listRes.body.data.find((u: { username: string }) => {
        return u.username === 'admin';
      });

      const response = await authenticatedTestClient(aliceToken).get(
        `/api/v1/users/${admin.id}`
      );

      expect(response.status).toBe(403);
    });
  });

  describe('DELETE /api/v1/users/:id', () => {
    test('admin can delete a user', async () => {
      const createRes = await authenticatedTestClient(adminToken)
        .post('/api/v1/users')
        .send({ username: 'todelete', password: 'pass' });
      const { id } = createRes.body;

      const deleteRes = await authenticatedTestClient(adminToken).delete(
        `/api/v1/users/${id}`
      );
      expect(deleteRes.status).toBe(204);

      const getRes = await authenticatedTestClient(adminToken).get(
        `/api/v1/users/${id}`
      );
      expect(getRes.status).toBe(404);
    });

    test('unauthenticated request cannot delete a user', async () => {
      const listRes =
        await authenticatedTestClient(adminToken).get('/api/v1/users');
      const alice = listRes.body.data.find((u: { username: string }) => {
        return u.username === 'alice';
      });

      const response = await testClient.delete(`/api/v1/users/${alice.id}`);

      expect(response.status).toBe(401);
    });

    test('a token issued to a since-deleted user is rejected as unauthenticated', async () => {
      const createRes = await authenticatedTestClient(adminToken)
        .post('/api/v1/users')
        .send({ username: 'ghostuser', password: 'ghostpass' });
      const ghostId = createRes.body.id;
      const ghostToken = await loginAs('ghostuser', 'ghostpass');

      await authenticatedTestClient(adminToken).delete(
        `/api/v1/users/${ghostId}`
      );

      const response =
        await authenticatedTestClient(ghostToken).get('/api/v1/users/me');

      expect(response.status).toBe(401);
    });

    test('returns 404 for a non-existent user', async () => {
      const response = await authenticatedTestClient(adminToken).delete(
        '/api/v1/users/usr_nonexistent12345'
      );

      expect(response.status).toBe(404);
      expect(response.body.error.code).toBe('RESOURCE_NOT_FOUND');
      expect(response.body.error.message).toBe(
        "User 'usr_nonexistent12345' not found."
      );
    });

    test('non-admin user cannot delete a user', async () => {
      const aliceToken = await loginAs('alice', 'alicepass');
      const listRes =
        await authenticatedTestClient(adminToken).get('/api/v1/users');
      const admin = listRes.body.data.find((u: { username: string }) => {
        return u.username === 'admin';
      });

      const response = await authenticatedTestClient(aliceToken).delete(
        `/api/v1/users/${admin.id}`
      );

      expect(response.status).toBe(403);
    });

    test('deletes a user who owns an API key (no bare 500)', async () => {
      const createRes = await authenticatedTestClient(adminToken)
        .post('/api/v1/users')
        .send({ username: 'keyowner', password: 'keyownerpass' });
      const { id } = createRes.body;

      const userRow = await db.User.findOne({ where: { publicId: id } });
      const key = await db.ApiKey.create({
        userId: userRow!.id as number,
        projectId: null,
        name: 'owned-key',
        keyPrefix: 'sk_testk',
        keyHash: 'not-a-real-hash',
        policyIds: [],
      });

      const deleteRes = await authenticatedTestClient(adminToken).delete(
        `/api/v1/users/${id}`
      );
      expect(deleteRes.status).toBe(204);

      // The owned key must be cascade-deleted along with the user.
      const keyAfter = await db.ApiKey.findOne({
        where: { publicId: key.publicId as string },
      });
      expect(keyAfter).toBeNull();
    });

    test('second admin can also delete a user', async () => {
      const admin2Token = await loginAs('admin2', 'admin2pass');
      const createRes = await authenticatedTestClient(adminToken)
        .post('/api/v1/users')
        .send({ username: 'todelete2', password: 'pass' });
      const { id } = createRes.body;

      const response = await authenticatedTestClient(admin2Token).delete(
        `/api/v1/users/${id}`
      );

      expect(response.status).toBe(204);
    });
  });

  describe('PUT /api/v1/users/:id/policies', () => {
    test('non-array policy_ids returns 400', async () => {
      const createRes = await authenticatedTestClient(adminToken)
        .post('/api/v1/users')
        .send({ username: 'policyuser', password: 'pass' });
      const { id } = createRes.body;

      const response = await authenticatedTestClient(adminToken)
        .put(`/api/v1/users/${id}/policies`)
        .send({ policy_ids: 'not-an-array' });

      expect(response.status).toBe(400);
    });
  });

  describe('POST /api/v1/users/:id/api-keys', () => {
    let userId: string;
    let projectId: string;
    let organizationId: string;

    beforeAll(async () => {
      const user = await authenticatedTestClient(adminToken)
        .post('/api/v1/users')
        .send({ username: 'keyowner', password: 'pass' });
      userId = user.body.id;
      const project = await authenticatedTestClient(adminToken)
        .post('/api/v1/projects')
        .send({ name: 'Key owner project' });
      projectId = project.body.id;
      const organization = await authenticatedTestClient(adminToken)
        .post('/api/v1/organizations')
        .send({ name: 'Key owner organization', owner_id: userId });
      expect(organization.status).toBe(201);
      organizationId = organization.body.id;
    });

    const mint = (args: { token: string; id?: string; body: object }) => {
      return authenticatedTestClient(args.token)
        .post(`/api/v1/users/${args.id ?? userId}/api-keys`)
        .send(args.body);
    };

    test('admin creates a key the user holds, scoped to a project', async () => {
      const response = await mint({
        token: adminToken,
        body: { name: 'project key', project_id: projectId },
      });

      expect(response.status).toBe(201);
      expect(response.body).toMatchObject({
        name: 'project key',
        user_id: userId,
        project_id: projectId,
        organization_id: null,
        policy_ids: [],
      });

      const me = await authenticatedTestClient(response.body.key).get(
        '/api/v1/users/me'
      );
      expect(me.status).toBe(200);
      expect(me.body).toMatchObject({ id: userId, role: 'user' });
    });

    test('the key holds only what its user holds', async () => {
      const minted = await mint({
        token: adminToken,
        body: { name: 'no grant', project_id: projectId },
      });

      const response = await authenticatedTestClient(minted.body.key).get(
        `/api/v1/agents?project_id=${projectId}`
      );
      expect(response.status).toBe(403);
    });

    test('admin creates an organization key and an unscoped key', async () => {
      const organizationKey = await mint({
        token: adminToken,
        body: { name: 'organization key', organization_id: organizationId },
      });
      expect(organizationKey.status).toBe(201);
      expect(organizationKey.body).toMatchObject({
        user_id: userId,
        project_id: null,
        organization_id: organizationId,
      });

      const unscoped = await mint({
        token: adminToken,
        body: { name: 'unscoped' },
      });
      expect(unscoped.status).toBe(201);
      expect(unscoped.body).toMatchObject({
        user_id: userId,
        project_id: null,
        organization_id: null,
      });
    });

    test('refuses an unknown user, project or organization, and both scopes', async () => {
      const unknownUser = await mint({
        token: adminToken,
        id: 'user_doesnotexist',
        body: { name: 'x' },
      });
      expect(unknownUser.status).toBe(404);

      for (const scope of [
        { project_id: 'proj_doesnotexist' },
        { organization_id: 'org_doesnotexist' },
        { project_id: projectId, organization_id: organizationId },
      ]) {
        const response = await mint({
          token: adminToken,
          body: { name: 'x', ...scope },
        });
        expect(response.status).toBe(400);
        expect(response.body.error.code).toBe('VALIDATION_FAILED');
      }
    });

    test('unauthenticated request is refused', async () => {
      const response = await testClient
        .post(`/api/v1/users/${userId}/api-keys`)
        .send({ name: 'x' });
      expect(response.status).toBe(401);
    });

    test('a non-admin cannot create a key, not even their own', async () => {
      const response = await mint({
        token: await loginAs('keyowner', 'pass'),
        body: { name: 'x' },
      });
      expect(response.status).toBe(403);
    });

    test('a key bound to a project, an organization or policies cannot', async () => {
      const policy = await authenticatedTestClient(adminToken)
        .post('/api/v1/policies')
        .send({
          name: 'mint only',
          document: {
            statement: [
              { effect: 'Allow', action: ['users:CreateUserApiKey'] },
            ],
          },
        });
      expect(policy.status).toBe(201);

      for (const bound of [
        { project_id: projectId },
        { organization_id: organizationId },
        { policy_ids: [policy.body.id] },
      ]) {
        const key = await authenticatedTestClient(adminToken)
          .post('/api/v1/api-keys')
          .send({ name: 'bound admin key', ...bound });
        expect(key.status).toBe(201);

        const response = await mint({
          token: key.body.key,
          body: { name: 'x', project_id: projectId },
        });
        expect(response.status).toBe(403);
      }
    });

    test('a user granted the action by policy cannot', async () => {
      const policy = await authenticatedTestClient(adminToken)
        .post('/api/v1/policies')
        .send({
          name: 'every action',
          document: { statement: [{ effect: 'Allow', action: ['*'] }] },
        });
      const user = await authenticatedTestClient(adminToken)
        .post('/api/v1/users')
        .send({ username: 'grantedminter', password: 'pass' });
      const attached = await authenticatedTestClient(adminToken)
        .put(`/api/v1/users/${user.body.id}/policies`)
        .send({ policy_ids: [policy.body.id] });
      expect(attached.status).toBe(204);

      const response = await mint({
        token: await loginAs('grantedminter', 'pass'),
        body: { name: 'x' },
      });
      expect(response.status).toBe(403);
    });

    test('the audit log says who created the key and for whom, never the key', async () => {
      const admin =
        await authenticatedTestClient(adminToken).get('/api/v1/users/me');
      const minted = await mint({
        token: adminToken,
        body: { name: 'audited', project_id: projectId },
      });
      const refused = await mint({
        token: await loginAs('keyowner', 'pass'),
        body: { name: 'x' },
      });

      const log = await authenticatedTestClient(adminToken)
        .get('/api/v1/audit-log')
        .query({ action: 'users:CreateUserApiKey' });
      expect(log.status).toBe(200);
      const entryOf = (response: { headers: Record<string, string> }) => {
        return log.body.data.find((entry: { request_id: string }) => {
          return entry.request_id === response.headers['x-request-id'];
        });
      };

      expect(entryOf(minted)).toMatchObject({
        outcome: 'success',
        status: 201,
        principal_id: admin.body.id,
        resource_srn: `srn:user/${userId}`,
        resource_public_id: minted.body.id,
      });
      expect(entryOf(refused)).toMatchObject({
        outcome: 'denied',
        status: 403,
        principal_id: userId,
        resource_srn: `srn:user/${userId}`,
      });
      expect(JSON.stringify(log.body)).not.toContain(minted.body.key);
    });
  });
});
