import { AsyncLocalStorage } from 'node:async_hooks';
import http from 'node:http';

import { app } from 'src/app';
import request from 'supertest';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { pollFor } from '../../fixtures/poll';
import { sequelize } from '../../setupTestsAfterEnv';
import { authenticatedTestClient } from '../../testClient';

/**
 * An authorized read resolves its credential, project, organization and
 * policy rows once: a read through an IAM token minted by a project key, for
 * a user in an organization with control policies, runs a bounded number of
 * statements, and every row it caches is read again on the next request.
 */
describe('GET /api/v1/documents/{document_id} on an IAM token of a project key', () => {
  let adminToken: string;
  let userToken: string;
  let userId: string;
  let projectId: string;
  let organizationId: string;
  let documentId: string;

  const admin = () => {
    return authenticatedTestClient(adminToken);
  };

  const controlPolicy = async (statement: unknown[]) => {
    const res = await admin()
      .post('/api/v1/policies')
      .send({ document: { statement } });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const mintKey = async () => {
    const res = await authenticatedTestClient(userToken)
      .post('/api/v1/api-keys')
      .send({ name: 'project key', project_id: projectId });
    expect(res.status).toBe(201);
    return { key: res.body.key as string, keyId: res.body.id as string };
  };

  const mintToken = async (key: string) => {
    const res = await authenticatedTestClient(key)
      .post('/api/v1/iam/tokens')
      .send({ principal: { type: 'end_user', id: 'usr_reader' } });
    expect(res.status).toBe(201);
    return res.body.token as string;
  };

  const read = (token: string) => {
    return authenticatedTestClient(token).get(
      `/api/v1/documents/${documentId}`
    );
  };

  /**
   * The statements one read sends the database: a server of its own, started
   * inside an async context, so the queue's background work is not counted.
   */
  const statementsOfRead = async (token: string) => {
    const statements: string[] = [];
    const scope = new AsyncLocalStorage<string[]>();
    const server = scope.run(statements, () => {
      return http.createServer(app.callback()).listen(0);
    });
    const previous = sequelize.options.logging;
    sequelize.options.logging = (sql: string) => {
      scope.getStore()?.push(sql);
    };
    try {
      const res = await request(server)
        .get(`/api/v1/documents/${documentId}`)
        .set('Authorization', `Bearer ${token}`);
      return { status: res.status, statements };
    } finally {
      sequelize.options.logging = previous;
      server.closeAllConnections();
      await new Promise((resolve) => {
        server.close(resolve);
      });
    }
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'authreadqueries',
      policyActions: ['documents:*', 'api-keys:*', 'iam:*'],
      createNoPermUser: false,
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;
    userId = setup.userId;
    projectId = setup.projectId;

    const organization = await admin()
      .post('/api/v1/organizations')
      .send({ name: 'Read queries', owner_id: userId });
    expect(organization.status).toBe(201);
    organizationId = organization.body.id;
    const added = await admin().put(
      `/api/v1/organizations/${organizationId}/projects/${projectId}`
    );
    expect(added.status).toBe(204);
    const allowAll = await controlPolicy([
      { effect: 'Allow', action: ['*'], resource: ['*'] },
    ]);
    const denyDelete = await controlPolicy([
      { effect: 'Deny', action: ['documents:DeleteDocument'], resource: ['*'] },
    ]);
    const attached = await admin()
      .patch(`/api/v1/organizations/${organizationId}`)
      .send({ control_policy_ids: [allowAll, denyDelete] });
    expect(attached.status).toBe(200);

    const doc = await authenticatedTestClient(userToken)
      .post('/api/v1/documents')
      .send({ project_id: projectId, content: 'Read me.', filename: 'r.txt' });
    expect(doc.status).toBe(201);
    documentId = doc.body.id;
    // Ingestion settles first, so its queued work runs no statement counted.
    await pollFor({
      read: () => {
        return authenticatedTestClient(userToken).get(
          `/api/v1/documents/${documentId}`
        );
      },
      pick: (res) => {
        return res.body.status === 'ready' ? true : undefined;
      },
    });
  });

  test('runs at most 6 statements', async () => {
    const token = await mintToken((await mintKey()).key);
    const { status, statements } = await statementsOfRead(token);
    expect(status).toBe(200);
    expect(statements.length).toBeLessThanOrEqual(6);
  });

  describe('nothing outlives the request', () => {
    test('a deleted key refuses the next read', async () => {
      const { key, keyId } = await mintKey();
      const token = await mintToken(key);
      expect((await read(token)).status).toBe(200);
      const deleted = await authenticatedTestClient(userToken).delete(
        `/api/v1/api-keys/${keyId}`
      );
      expect(deleted.status).toBe(204);
      expect((await read(token)).status).toBe(404);
    });

    test('a detached user policy refuses the next read', async () => {
      const setup = await setupProjectWithUsers({
        prefix: 'authreadpolicy',
        policyActions: ['documents:*', 'api-keys:*', 'iam:*'],
        createNoPermUser: false,
      });
      const ownToken = setup.userToken;
      const doc = await authenticatedTestClient(ownToken)
        .post('/api/v1/documents')
        .send({ project_id: setup.projectId, content: 'x', filename: 'x.txt' });
      expect(doc.status).toBe(201);
      const path = `/api/v1/documents/${doc.body.id}`;
      expect((await authenticatedTestClient(ownToken).get(path)).status).toBe(
        200
      );
      const detached = await authenticatedTestClient(setup.adminToken)
        .put(`/api/v1/users/${setup.userId}/policies`)
        .send({ policy_ids: [] });
      expect(detached.status).toBe(204);
      expect((await authenticatedTestClient(ownToken).get(path)).status).toBe(
        404
      );
    });

    test("a Deny attached to the project's organization refuses the next read", async () => {
      const setup = await setupProjectWithUsers({
        prefix: 'authreadorg',
        policyActions: ['documents:*'],
        createNoPermUser: false,
      });
      const ownToken = setup.userToken;
      const doc = await authenticatedTestClient(ownToken)
        .post('/api/v1/documents')
        .send({ project_id: setup.projectId, content: 'y', filename: 'y.txt' });
      expect(doc.status).toBe(201);
      const path = `/api/v1/documents/${doc.body.id}`;
      expect((await authenticatedTestClient(ownToken).get(path)).status).toBe(
        200
      );
      const deny = await controlPolicy([
        { effect: 'Allow', action: ['*'], resource: ['*'] },
        { effect: 'Deny', action: ['documents:GetDocument'], resource: ['*'] },
      ]);
      const group = await admin()
        .post('/api/v1/organizations')
        .send({ name: 'Joined later', owner_id: setup.userId });
      expect(group.status).toBe(201);
      const fixed = await admin()
        .patch(`/api/v1/organizations/${group.body.id}`)
        .send({ control_policy_ids: [deny] });
      expect(fixed.status).toBe(200);
      const joined = await admin().put(
        `/api/v1/organizations/${group.body.id}/projects/${setup.projectId}`
      );
      expect(joined.status).toBe(204);
      expect((await authenticatedTestClient(ownToken).get(path)).status).toBe(
        403
      );
    });
  });
});
