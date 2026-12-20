import { declareDenialCodes, parseDenialCodes } from 'src/errors';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient, testClient } from '../../testClient';

// A task create is checked on the workflow it starts on, with the request's
// caller context, so an organization's control policy conditioned on the
// workflow's system tags refuses it there, except for the product it names.

const PREFIX_ENV = 'NATURALI_ENGINE_SYSTEM_TAG_PREFIX';
const CONTEXT_HEADER = 'X-Naturali-Engine-Caller-Context';
const CODE = 'PRODUCT_TASK_READ_ONLY';
const HINT = 'Create the task through the product.';
const DENIAL = { code: CODE, message: 'This workflow belongs to its product.' };
const STAMP = { naturali_product: 'track' };

const CONTROL = {
  statement: [
    { effect: 'Allow', action: ['*'], resource: ['*'] },
    {
      effect: 'Deny',
      action: ['tasks:CreateTask'],
      resource: ['*'],
      condition: {
        StringEquals: { 'iam:SystemTag/naturali_product': 'track' },
        StringNotEquals: { 'iam:CallerContext/product': 'track' },
      },
      denial: DENIAL,
    },
  ],
};

const STATES = [{ name: 'todo', initial: true }, { name: 'done' }];
const TRANSITIONS = [{ name: 'finish', from: ['todo'], to: 'done' }];

describe("a task create on a product's workflow", () => {
  let adminToken: string;
  let userToken: string;
  let projectKey: string;
  let projectId: string;
  let organizationId: string;
  let stampedWorkflowId: string;
  let plainWorkflowId: string;
  let previousPrefix: string | undefined;
  let seq = 0;

  const admin = () => {
    return authenticatedTestClient(adminToken);
  };
  const tenant = () => {
    return authenticatedTestClient(userToken);
  };
  const unique = (label: string) => {
    seq += 1;
    return `taskcreate-${label}-${seq}`;
  };

  const createWorkflow = async () => {
    const res = await tenant()
      .post('/api/v1/workflows')
      .send({
        project_id: projectId,
        name: unique('flow'),
        states: STATES,
        transitions: TRANSITIONS,
      });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const create = (args: { workflowId: string; contextToken?: string }) => {
    const request = authenticatedTestClient(projectKey).post('/api/v1/tasks');
    if (args.contextToken) request.set(CONTEXT_HEADER, args.contextToken);
    return request.send({
      project_id: projectId,
      workflow_id: args.workflowId,
      title: 'x',
    });
  };

  const contextToken = async (product: string) => {
    const res = await admin()
      .post('/api/v1/iam/caller-context-tokens')
      .send({ project_id: projectId, context: { product } });
    expect(res.status).toBe(201);
    return res.body.token as string;
  };

  beforeAll(async () => {
    previousPrefix = process.env[PREFIX_ENV];
    process.env[PREFIX_ENV] = 'naturali_';
    declareDenialCodes({
      codes: parseDenialCodes({
        config: { denial_codes: [{ code: CODE, hint: HINT }] },
        source: 'test',
      }),
    });
    const setup = await setupProjectWithUsers({
      prefix: 'taskcreate',
      policyActions: ['workflows:*', 'tasks:*'],
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;
    projectId = setup.projectId;
    const minted = await tenant()
      .post('/api/v1/api-keys')
      .send({ name: 'project', project_id: projectId });
    expect(minted.status).toBe(201);
    projectKey = minted.body.key;
    const organization = await admin()
      .post('/api/v1/organizations')
      .send({ name: 'Product', owner_id: setup.userId });
    expect(organization.status).toBe(201);
    organizationId = organization.body.id;
    const added = await admin().put(
      `/api/v1/organizations/${organizationId}/projects/${projectId}`
    );
    expect(added.status).toBe(204);
    const control = await admin()
      .post('/api/v1/policies')
      .send({ document: CONTROL });
    expect(control.status).toBe(201);
    const attached = await admin()
      .patch(`/api/v1/organizations/${organizationId}`)
      .send({ control_policy_ids: [control.body.id] });
    expect(attached.status).toBe(200);
    stampedWorkflowId = await createWorkflow();
    const stamped = await admin()
      .put(`/api/v1/workflows/${stampedWorkflowId}/system-tags`)
      .send(STAMP);
    expect(stamped.status).toBe(200);
    plainWorkflowId = await createWorkflow();
  });

  afterAll(() => {
    declareDenialCodes({ codes: new Map() });
    if (previousPrefix === undefined) delete process.env[PREFIX_ENV];
    else process.env[PREFIX_ENV] = previousPrefix;
  });

  test('without a credential is 401', async () => {
    const res = await testClient.post('/api/v1/tasks').send({
      project_id: projectId,
      workflow_id: stampedWorkflowId,
      title: 'x',
    });

    expect(res.status).toBe(401);
  });

  test('a project key is refused with the declared code', async () => {
    const res = await create({ workflowId: stampedWorkflowId });

    expect(res.status).toBe(403);
    expect(res.body.error).toMatchObject({
      code: CODE,
      message: DENIAL.message,
      meta: {
        action: 'tasks:CreateTask',
        denied_by: { type: 'organization', id: organizationId },
      },
    });
  });

  test('the product its caller context names creates the task', async () => {
    const res = await create({
      workflowId: stampedWorkflowId,
      contextToken: await contextToken('track'),
    });

    expect(res.status).toBe(201);
  });

  test('another product’s caller context is refused', async () => {
    const res = await create({
      workflowId: stampedWorkflowId,
      contextToken: await contextToken('other'),
    });

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe(CODE);
  });

  test('a workflow no product stamped takes the project key’s task', async () => {
    const res = await create({ workflowId: plainWorkflowId });

    expect(res.status).toBe(201);
  });
});
