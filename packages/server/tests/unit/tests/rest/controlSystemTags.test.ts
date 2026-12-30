import { setupProjectWithUsers, testGrant } from '../../fixtures/bootstrap';
import { authenticatedTestClient, testClient } from '../../testClient';

const PREFIX_ENV = 'NATURALI_ENGINE_SYSTEM_TAG_PREFIX';

const DENY_ONLY = {
  statement: [{ effect: 'Deny', action: ['secrets:GetSecret'] }],
};

const STATES = [{ name: 'todo', initial: true }, { name: 'done' }];
const TRANSITIONS = [{ name: 'finish', from: ['todo'], to: 'done' }];

/**
 * Formations, ingestion rules, policies, workflows and tasks carry
 * `system_tags`: returned on reads, written by an unrestricted credential
 * under the deployment's prefix, refused on every tenant write.
 */
describe('system tags on formations, ingestion rules, policies, workflows and tasks', () => {
  let adminToken: string;
  let userToken: string;
  let projectId: string;
  let toolId: string;
  let previousPrefix: string | undefined;
  let seq = 0;

  const admin = () => {
    return authenticatedTestClient(adminToken);
  };
  const tenant = () => {
    return authenticatedTestClient(userToken);
  };

  const createFormation = async () => {
    seq += 1;
    const res = await tenant()
      .post('/api/v1/formations')
      .send({
        project_id: projectId,
        name: `ctlsys-stack-${seq}`,
        template: { resources: {} },
      });
    expect(res.status).toBe(201);
    return `/api/v1/formations/${res.body.id}`;
  };

  const createIngestionRule = async () => {
    seq += 1;
    const res = await admin()
      .post('/api/v1/ingestion-rules')
      .send({
        project_id: projectId,
        content_type_glob: `application/x-ctlsys-${seq}`,
        tool_id: toolId,
        policy_ids: await testGrant({ token: adminToken }),
      });
    expect(res.status).toBe(201);
    return `/api/v1/ingestion-rules/${res.body.id}`;
  };

  const createPolicy = async () => {
    const res = await tenant()
      .post('/api/v1/policies')
      .send({ project_id: projectId, document: DENY_ONLY });
    expect(res.status).toBe(201);
    return `/api/v1/policies/${res.body.id}`;
  };

  const createWorkflowId = async () => {
    seq += 1;
    const res = await tenant()
      .post('/api/v1/workflows')
      .send({
        project_id: projectId,
        name: `ctlsys-flow-${seq}`,
        states: STATES,
        transitions: TRANSITIONS,
      });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const createWorkflow = async () => {
    return `/api/v1/workflows/${await createWorkflowId()}`;
  };

  const createTask = async () => {
    const res = await tenant()
      .post('/api/v1/tasks')
      .send({
        project_id: projectId,
        workflow_id: await createWorkflowId(),
        title: 'ctlsys-task',
      });
    expect(res.status).toBe(201);
    return `/api/v1/tasks/${res.body.id}`;
  };

  const RESOURCES: Record<string, () => Promise<string>> = {
    formation: createFormation,
    ingestion_rule: createIngestionRule,
    policy: createPolicy,
    workflow: createWorkflow,
    task: createTask,
  };
  const TYPES = Object.keys(RESOURCES);

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'ctlsys',
      policyActions: [
        'formations:*',
        'ingestion-rules:*',
        'policies:*',
        'workflows:*',
        'tasks:*',
      ],
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;
    projectId = setup.projectId;
    const tool = await admin()
      .post('/api/v1/tools')
      .send({
        project_id: projectId,
        name: 'ctlsys-converter',
        type: 'http',
        execute: { url: 'https://example.test/convert', method: 'POST' },
      });
    expect(tool.status).toBe(201);
    toolId = tool.body.id;
  });

  beforeEach(() => {
    previousPrefix = process.env[PREFIX_ENV];
    process.env[PREFIX_ENV] = 'platform_';
  });

  afterEach(() => {
    if (previousPrefix === undefined) delete process.env[PREFIX_ENV];
    else process.env[PREFIX_ENV] = previousPrefix;
  });

  describe('PUT /api/v1/<resource>/{id}/system-tags', () => {
    test.each(TYPES)(
      '%s: writes the prefixed keys, read back on the record',
      async (type) => {
        const path = await RESOURCES[type]();

        const res = await admin()
          .put(`${path}/system-tags`)
          .send({ platform_managed: 'true' });

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ platform_managed: 'true' });
        const read = await admin().get(path);
        expect(read.body.system_tags).toEqual({ platform_managed: 'true' });
      }
    );

    test.each(TYPES)(
      '%s: a record nothing stamped reads an empty bag',
      async (type) => {
        const path = await RESOURCES[type]();

        const read = await tenant().get(path);

        expect(read.status).toBe(200);
        expect(read.body.system_tags).toEqual({});
      }
    );

    test.each(TYPES)('%s: refuses a key outside the prefix', async (type) => {
      const path = await RESOURCES[type]();

      const res = await admin()
        .put(`${path}/system-tags`)
        .send({ team: 'red' });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expect(res.body.error.meta.keys).toEqual(['team']);
    });

    test('refuses a list, an empty one too', async () => {
      const path = await RESOURCES[TYPES[0]]();

      for (const body of [['a'], []]) {
        const res = await admin().put(`${path}/system-tags`).send(body);

        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_FAILED');
      }
    });

    test.each(TYPES)('%s: returns 401 without credentials', async (type) => {
      const path = await RESOURCES[type]();

      const res = await testClient
        .put(`${path}/system-tags`)
        .send({ platform_managed: 'true' });

      expect(res.status).toBe(401);
    });

    test.each(TYPES)(
      '%s: returns 403 to a tenant granted every action of the module',
      async (type) => {
        const path = await RESOURCES[type]();

        const res = await tenant()
          .put(`${path}/system-tags`)
          .send({ platform_managed: 'true' });

        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('ADMIN_CREDENTIAL_REQUIRED');
        const read = await admin().get(path);
        expect(read.body.system_tags).toEqual({});
      }
    );

    test.each(TYPES)(
      '%s: returns 403 to an admin key bound to the project',
      async (type) => {
        const path = await RESOURCES[type]();
        seq += 1;
        const key = await admin()
          .post('/api/v1/api-keys')
          .send({ project_id: projectId, name: `ctlsys-key-${seq}` });
        expect(key.status).toBe(201);

        const res = await authenticatedTestClient(key.body.key)
          .put(`${path}/system-tags`)
          .send({ platform_managed: 'true' });

        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('ADMIN_CREDENTIAL_REQUIRED');
      }
    );

    test.each([
      ['formations', 'form_V1StGXR8Z5jdHi6B'],
      ['ingestion-rules', 'igr_V1StGXR8Z5jdHi6B'],
      ['policies', 'pol_V1StGXR8Z5jdHi6B'],
      ['workflows', 'wfl_V1StGXR8Z5jdHi6B'],
      ['tasks', 'task_V1StGXR8Z5jdHi6B'],
    ])('%s: returns 404 for an unknown id', async (segment, id) => {
      const res = await admin()
        .put(`/api/v1/${segment}/${id}/system-tags`)
        .send({ platform_managed: 'true' });

      expect(res.status).toBe(404);
    });
  });

  describe('PATCH /api/v1/<resource>/{id}/system-tags', () => {
    test.each(TYPES)('%s: merges into the prefixed keys', async (type) => {
      const path = await RESOURCES[type]();
      await admin()
        .put(`${path}/system-tags`)
        .send({ platform_managed: 'true' });

      const res = await admin()
        .patch(`${path}/system-tags`)
        .send({ platform_tier: 'pro' });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        platform_managed: 'true',
        platform_tier: 'pro',
      });
    });

    test.each(TYPES)('%s: returns 403 to a tenant', async (type) => {
      const path = await RESOURCES[type]();

      const res = await tenant()
        .patch(`${path}/system-tags`)
        .send({ platform_tier: 'pro' });

      expect(res.status).toBe(403);
    });
  });

  describe('a tenant write naming system_tags', () => {
    const SYSTEM_TAGS = { platform_managed: 'true' };

    test('POST /api/v1/formations is refused', async () => {
      const res = await tenant()
        .post('/api/v1/formations')
        .send({
          project_id: projectId,
          name: 'ctlsys-refused',
          template: { resources: {} },
          system_tags: SYSTEM_TAGS,
        });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('PUT /api/v1/formations/{id} is refused', async () => {
      const path = await createFormation();

      const res = await tenant()
        .put(path)
        .send({ template: { resources: {} }, system_tags: SYSTEM_TAGS });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('POST /api/v1/ingestion-rules is refused', async () => {
      const res = await admin().post('/api/v1/ingestion-rules').send({
        project_id: projectId,
        content_type_glob: 'application/x-ctlsys-refused',
        tool_id: toolId,
        system_tags: SYSTEM_TAGS,
      });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('PATCH /api/v1/ingestion-rules/{id} is refused', async () => {
      const path = await createIngestionRule();

      const res = await admin().patch(path).send({ system_tags: SYSTEM_TAGS });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('POST /api/v1/policies is refused', async () => {
      const res = await tenant().post('/api/v1/policies').send({
        project_id: projectId,
        document: DENY_ONLY,
        system_tags: SYSTEM_TAGS,
      });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('PUT /api/v1/policies/{id} is refused', async () => {
      const path = await createPolicy();

      const res = await tenant()
        .put(path)
        .send({ document: DENY_ONLY, system_tags: SYSTEM_TAGS });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test.each([
      ['policy', { document: DENY_ONLY }],
      [
        'ingestion_rule',
        { content_type_glob: 'application/x-ctlsys-template' },
      ],
    ])('a formation template declaring a %s is refused', async (type, base) => {
      const res = await tenant()
        .post('/api/v1/formations')
        .send({
          project_id: projectId,
          name: `ctlsys-template-${type}`,
          template: {
            resources: {
              Managed: {
                type,
                properties: { ...base, system_tags: SYSTEM_TAGS },
              },
            },
          },
        });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expect(JSON.stringify(res.body.error.meta.details)).toContain(
        'system_tags'
      );
    });
  });
});
