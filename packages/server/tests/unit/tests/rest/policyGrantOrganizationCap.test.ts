import { declareDenialCodes, parseDenialCodes } from 'src/errors';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient, testClient } from '../../testClient';

// An organization's cap binds every check its carriers' work makes, so at
// attach a conditioned Deny in it is left to the run-time check, which has the
// resource and the caller context to decide it.

const PREFIX_ENV = 'NATURALI_ENGINE_SYSTEM_TAG_PREFIX';
const CODE = 'PRODUCT_TASK_READ_ONLY';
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
    { effect: 'Deny', action: ['tasks:DeleteTask'], resource: ['*'] },
  ],
};

const STATES = [{ name: 'todo', initial: true }, { name: 'done' }];
const TRANSITIONS = [{ name: 'finish', from: ['todo'], to: 'done' }];

describe("a grant under an organization's conditioned Deny", () => {
  let adminToken: string;
  let userToken: string;
  let projectId: string;
  let stampedWorkflowId: string;
  let plainWorkflowId: string;
  let toolId: string;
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
    return `grantcap-${label}-${seq}`;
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

  const createPolicy = async (statement: unknown[]) => {
    const res = await tenant()
      .post('/api/v1/policies')
      .send({
        project_id: projectId,
        name: unique('pol'),
        document: { statement },
      });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const createTaskGrant = (workflowId: string) => {
    return createPolicy([
      {
        effect: 'Allow',
        action: ['tasks:CreateTask'],
        resource: [`srn:project/${projectId}/workflow/${workflowId}/task`],
      },
      {
        effect: 'Allow',
        action: ['tools:CallTool'],
        resource: [`srn:project/${projectId}/tool/${toolId}`],
      },
    ]);
  };

  const createTrigger = (args: { policyId: string; workflowId: string }) => {
    return tenant()
      .post('/api/v1/triggers')
      .send({
        project_id: projectId,
        name: unique('trigger'),
        type: 'manual',
        target_type: 'tool',
        target_id: toolId,
        action: 'create-task',
        input: { workflow_id: args.workflowId, title: 'x' },
        policy_ids: [args.policyId],
      });
  };

  beforeAll(async () => {
    previousPrefix = process.env[PREFIX_ENV];
    process.env[PREFIX_ENV] = 'naturali_';
    declareDenialCodes({
      codes: parseDenialCodes({
        config: { denial_codes: [{ code: CODE, hint: 'Use the product.' }] },
        source: 'test',
      }),
    });
    const setup = await setupProjectWithUsers({
      prefix: 'grantcap',
      policyActions: [
        'workflows:*',
        'tasks:*',
        'triggers:*',
        'policies:*',
        'tools:*',
      ],
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;
    projectId = setup.projectId;
    const organization = await admin()
      .post('/api/v1/organizations')
      .send({ name: 'Product', owner_id: setup.userId });
    expect(organization.status).toBe(201);
    const organizationId = organization.body.id as string;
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
    const tool = await tenant()
      .post('/api/v1/tools')
      .send({
        project_id: projectId,
        type: 'builtin',
        name: unique('tool'),
        actions: ['create-task'],
      });
    expect(tool.status).toBe(201);
    toolId = tool.body.id;
  });

  afterAll(() => {
    declareDenialCodes({ codes: new Map() });
    if (previousPrefix === undefined) delete process.env[PREFIX_ENV];
    else process.env[PREFIX_ENV] = previousPrefix;
  });

  describe('POST /api/v1/triggers', () => {
    test('without a credential is 401', async () => {
      const res = await testClient.post('/api/v1/triggers').send({});

      expect(res.status).toBe(401);
    });

    test('attaches a policy granting the action the Deny conditions', async () => {
      const policyId = await createTaskGrant(plainWorkflowId);

      const res = await createTrigger({
        policyId,
        workflowId: plainWorkflowId,
      });

      expect(res.status).toBe(201);
      expect(res.body.id).toMatch(/^trg_/);
    });

    test('an unconditioned Deny still leaves its action ungranted', async () => {
      const policyId = await createPolicy([
        {
          effect: 'Allow',
          action: ['tasks:DeleteTask'],
          resource: [
            `srn:project/${projectId}/workflow/${plainWorkflowId}/task/*`,
          ],
        },
      ]);

      const res = await createTrigger({
        policyId,
        workflowId: plainWorkflowId,
      });

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('POLICY_GRANT_NOT_HELD');
    });
  });

  describe('POST /api/v1/triggers/:trigger_id/fire', () => {
    test('creates the task on a workflow no product stamped', async () => {
      const policyId = await createTaskGrant(plainWorkflowId);
      const trigger = await createTrigger({
        policyId,
        workflowId: plainWorkflowId,
      });
      expect(trigger.status).toBe(201);

      const res = await tenant()
        .post(`/api/v1/triggers/${trigger.body.id}/fire`)
        .send({});

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('completed');
      expect(res.body.result.output.workflow_id).toBe(plainWorkflowId);
    });

    test("the product's workflow is still refused at run time", async () => {
      const policyId = await createTaskGrant(stampedWorkflowId);
      const trigger = await createTrigger({
        policyId,
        workflowId: stampedWorkflowId,
      });
      expect(trigger.status).toBe(201);

      const res = await tenant()
        .post(`/api/v1/triggers/${trigger.body.id}/fire`)
        .send({});

      expect(res.body.status).toBe('failed');
      expect(res.body.error.code).toBe(CODE);
      const tasks = await tenant().get(
        `/api/v1/tasks?project_id=${projectId}&workflow_id=${stampedWorkflowId}`
      );
      expect(tasks.body.data).toEqual([]);
    });
  });
});
