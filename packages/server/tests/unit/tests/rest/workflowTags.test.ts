import {
  createScopedPrincipal,
  setupProjectWithUsers,
} from '../../fixtures/bootstrap';
import { authenticatedTestClient, loginAs, testClient } from '../../testClient';

const STATES = [{ name: 'todo', initial: true }, { name: 'done' }];
const TRANSITIONS = [{ name: 'finish', from: ['todo'], to: 'done' }];

/**
 * Workflow `tags`: the tag sub-resource, the `?tags=` list filter, and
 * `iam:ResourceTag/<key>` on a workflow's checks and listing.
 */
describe('workflow tags', () => {
  let adminToken: string;
  let userToken: string;
  let noPermToken: string;
  let readOnlyToken: string;
  let projectId: string;
  let workflowId: string;
  let seq = 0;

  const tenant = () => {
    return authenticatedTestClient(userToken);
  };

  const createWorkflow = async (tags?: Record<string, string>) => {
    seq += 1;
    const res = await tenant()
      .post('/api/v1/workflows')
      .send({
        project_id: projectId,
        name: `workflowtags-flow-${seq}`,
        states: STATES,
        transitions: TRANSITIONS,
        tags,
      });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const listedIds = async (args: { token: string; query: string }) => {
    const res = await authenticatedTestClient(args.token).get(
      `/api/v1/workflows?project_id=${projectId}&limit=100&${args.query}`
    );
    expect(res.status).toBe(200);
    return (res.body.data as { id: string }[]).map((workflow) => {
      return workflow.id;
    });
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'workflowtags',
      policyActions: ['workflows:*'],
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;
    noPermToken = setup.noPermToken!;
    projectId = setup.projectId;
    readOnlyToken = await createScopedPrincipal({
      adminToken,
      projectId,
      username: 'workflowtagsreader',
      actions: ['workflows:GetWorkflow', 'workflows:ListWorkflows'],
    });
    workflowId = await createWorkflow();
  });

  describe('the tag sub-resource', () => {
    test('PUT replaces the bag and GET reads it back', async () => {
      await tenant()
        .put(`/api/v1/workflows/${workflowId}/tags`)
        .send({ initial: 'value' });
      const replaced = await tenant()
        .put(`/api/v1/workflows/${workflowId}/tags`)
        .send({ team: 'ops' });

      expect(replaced.status).toBe(200);
      expect(replaced.body).toEqual({ team: 'ops' });
      const read = await tenant().get(`/api/v1/workflows/${workflowId}/tags`);
      expect(read.status).toBe(200);
      expect(read.body).toEqual({ team: 'ops' });
    });

    test('PATCH merges a tag the workflow reads back', async () => {
      await tenant()
        .put(`/api/v1/workflows/${workflowId}/tags`)
        .send({ team: 'ops' });
      const merged = await tenant()
        .patch(`/api/v1/workflows/${workflowId}/tags`)
        .send({ tier: 'gold' });

      expect(merged.status).toBe(200);
      expect(merged.body).toEqual({ team: 'ops', tier: 'gold' });
      const workflow = await tenant().get(`/api/v1/workflows/${workflowId}`);
      expect(workflow.body.tags).toEqual({ team: 'ops', tier: 'gold' });
    });

    test.each(['get', 'put', 'patch'] as const)(
      '%s without credentials is 401',
      async (method) => {
        const res = await testClient[method](
          `/api/v1/workflows/${workflowId}/tags`
        ).send({ a: 'b' });
        expect(res.status).toBe(401);
      }
    );

    test('a caller who may read but not update the workflow is 403 on a write', async () => {
      const read = await authenticatedTestClient(readOnlyToken).get(
        `/api/v1/workflows/${workflowId}/tags`
      );
      expect(read.status).toBe(200);

      const res = await authenticatedTestClient(readOnlyToken)
        .patch(`/api/v1/workflows/${workflowId}/tags`)
        .send({ team: 'ops' });
      expect(res.status).toBe(403);
    });

    test('a caller reaching nothing in the project is 404', async () => {
      const res = await authenticatedTestClient(noPermToken).get(
        `/api/v1/workflows/${workflowId}/tags`
      );
      expect(res.status).toBe(404);
    });

    test('an unknown workflow is 404', async () => {
      const res = await tenant().get('/api/v1/workflows/wfl_nonexistent/tags');
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('WORKFLOW_NOT_FOUND');
    });

    test.each([
      { name: 'a non-string value', body: { team: 42 } },
      { name: 'an array body', body: ['a', 'b'] },
    ])('$name is 400', async ({ body }) => {
      const res = await tenant()
        .put(`/api/v1/workflows/${workflowId}/tags`)
        .send(body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });
  });

  describe('?tags=', () => {
    test('narrows the list to the tagged workflows', async () => {
      const tagged = await createWorkflow({ area: 'billing' });
      await createWorkflow({ area: 'support' });

      expect(
        await listedIds({ token: userToken, query: 'tags=area:billing' })
      ).toEqual([tagged]);
    });

    test('a pair without a colon is 400', async () => {
      const res = await tenant().get('/api/v1/workflows?tags=area');
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });
  });

  test('a Deny on iam:ResourceTag refuses the workflow on get and on list', async () => {
    const username = 'workflowtagsdenied';
    const created = await authenticatedTestClient(adminToken)
      .post('/api/v1/users')
      .send({ username, password: `${username}pass` });
    const policy = await authenticatedTestClient(adminToken)
      .post('/api/v1/policies')
      .send({
        document: {
          statement: [
            { effect: 'Allow', action: ['workflows:*'] },
            {
              effect: 'Deny',
              action: ['workflows:GetWorkflow', 'workflows:ListWorkflows'],
              condition: { StringEquals: { 'iam:ResourceTag/secret': 'yes' } },
            },
          ],
        },
      });
    expect(policy.status).toBe(201);
    await authenticatedTestClient(adminToken)
      .put(`/api/v1/users/${created.body.id}/policies`)
      .send({ policy_ids: [policy.body.id] });
    const deniedToken = await loginAs(username, `${username}pass`);
    const hidden = await createWorkflow({ secret: 'yes' });

    const get = await authenticatedTestClient(deniedToken).get(
      `/api/v1/workflows/${hidden}`
    );
    expect(get.status).toBe(403);
    const listed = await listedIds({ token: deniedToken, query: '' });
    expect(listed).not.toContain(hidden);
    expect(listed).toContain(workflowId);
  });
});
