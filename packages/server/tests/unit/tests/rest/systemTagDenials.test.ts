import { declareDenialCodes, parseDenialCodes } from 'src/errors';

import {
  type AgentToolTurn,
  startAgentToolTurn,
} from '../../fixtures/agentToolTurn';
import { setupProjectWithUsers, testGrant } from '../../fixtures/bootstrap';
import { proposeCalls } from '../../fixtures/scriptedModel';
import { authenticatedTestClient } from '../../testClient';

// A control policy refuses tenant writes to a record an unrestricted
// credential stamped, answering its declared code on every surface; the
// operator still writes it.

const PREFIX_ENV = 'NATURALI_ENGINE_SYSTEM_TAG_PREFIX';
const CODE = 'MANAGED_RECORD_READ_ONLY';
const HINT = 'Change the record through the product that manages it.';
const DENIAL = { code: CODE, message: 'This record is managed.' };
const MANAGED = { naturali_managed: 'true' };

const DENY_MANAGED_WRITES = {
  effect: 'Deny',
  action: [
    'formations:UpdateFormation',
    'formations:DeleteFormation',
    'ingestion-rules:UpdateIngestionRule',
    'ingestion-rules:DeleteIngestionRule',
    'policies:UpdatePolicy',
    'policies:DeletePolicy',
    'organizations:UpdatePolicy',
    'organizations:DeletePolicy',
  ],
  resource: ['*'],
  condition: { StringEquals: { 'iam:SystemTag/naturali_managed': 'true' } },
  denial: DENIAL,
};

const CONTROL = {
  statement: [
    { effect: 'Allow', action: ['*'], resource: ['*'] },
    DENY_MANAGED_WRITES,
  ],
};

const DENY_ONLY = {
  statement: [{ effect: 'Deny', action: ['secrets:GetSecret'] }],
};
const DENY_OTHER = {
  statement: [{ effect: 'Deny', action: ['secrets:ListSecrets'] }],
};

describe('a system-tag condition on formations, ingestion rules and policies', () => {
  let adminToken: string;
  let userToken: string;
  let projectId: string;
  let organizationId: string;
  let toolId: string;
  let previousPrefix: string | undefined;
  let seq = 0;

  const admin = () => {
    return authenticatedTestClient(adminToken);
  };
  const tenant = () => {
    return authenticatedTestClient(userToken);
  };

  const stamp = async (path: string) => {
    const res = await admin().put(`${path}/system-tags`).send(MANAGED);
    expect(res.status).toBe(200);
  };

  const formationTemplate = (document: object) => {
    return {
      resources: { Plan: { type: 'policy', properties: { document } } },
    };
  };

  const createFormation = async (document: object = DENY_ONLY) => {
    seq += 1;
    const res = await tenant()
      .post('/api/v1/formations')
      .send({
        project_id: projectId,
        name: `sysdeny-stack-${seq}`,
        template: formationTemplate(document),
      });
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('active');
    return res.body.id as string;
  };

  const createIngestionRule = async () => {
    seq += 1;
    const res = await admin()
      .post('/api/v1/ingestion-rules')
      .send({
        project_id: projectId,
        content_type_glob: `application/x-sysdeny-${seq}`,
        tool_id: toolId,
        policy_ids: await testGrant({ token: adminToken }),
      });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const createPolicy = async (body: Record<string, unknown>) => {
    const res = await tenant()
      .post('/api/v1/policies')
      .send({ document: DENY_ONLY, ...body });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const expectDenial = (res: { status: number; body: { error: unknown } }) => {
    expect(res.status).toBe(403);
    expect(res.body.error).toMatchObject({
      code: CODE,
      message: DENIAL.message,
      hint: HINT,
      meta: { denied_by: { type: 'organization', id: organizationId } },
    });
  };

  beforeAll(async () => {
    declareDenialCodes({
      codes: parseDenialCodes({
        config: { denial_codes: [{ code: CODE, hint: HINT }] },
        source: 'test',
      }),
    });
    const setup = await setupProjectWithUsers({
      prefix: 'sysdeny',
      policyActions: ['formations:*', 'ingestion-rules:*', 'policies:*'],
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;
    projectId = setup.projectId;
    const organization = await admin()
      .post('/api/v1/organizations')
      .send({ name: 'Managed', owner_id: setup.userId });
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
    const tool = await admin()
      .post('/api/v1/tools')
      .send({
        project_id: projectId,
        name: 'sysdeny-converter',
        type: 'http',
        execute: { url: 'https://example.test/convert', method: 'POST' },
      });
    expect(tool.status).toBe(201);
    toolId = tool.body.id;
  });

  afterAll(() => {
    declareDenialCodes({ codes: new Map() });
  });

  beforeEach(() => {
    previousPrefix = process.env[PREFIX_ENV];
    process.env[PREFIX_ENV] = 'naturali_';
  });

  afterEach(() => {
    if (previousPrefix === undefined) delete process.env[PREFIX_ENV];
    else process.env[PREFIX_ENV] = previousPrefix;
  });

  describe('a tenant write to a stamped record answers the declared code', () => {
    test('PUT /api/v1/formations/{id}', async () => {
      const formationId = await createFormation();
      await stamp(`/api/v1/formations/${formationId}`);

      const res = await tenant()
        .put(`/api/v1/formations/${formationId}`)
        .send({ template: formationTemplate(DENY_OTHER) });

      expectDenial(res);
      expect(res.body.error.meta.action).toBe('formations:UpdateFormation');
    });

    test('DELETE /api/v1/formations/{id}', async () => {
      const formationId = await createFormation();
      await stamp(`/api/v1/formations/${formationId}`);

      expectDenial(await tenant().delete(`/api/v1/formations/${formationId}`));
    });

    test('PATCH /api/v1/ingestion-rules/{id}', async () => {
      const ruleId = await createIngestionRule();
      await stamp(`/api/v1/ingestion-rules/${ruleId}`);

      const res = await tenant()
        .patch(`/api/v1/ingestion-rules/${ruleId}`)
        .send({ metadata: { team: 'red' } });

      expectDenial(res);
    });

    test('DELETE /api/v1/ingestion-rules/{id}', async () => {
      const ruleId = await createIngestionRule();
      await stamp(`/api/v1/ingestion-rules/${ruleId}`);

      expectDenial(await tenant().delete(`/api/v1/ingestion-rules/${ruleId}`));
    });

    test('PUT /api/v1/policies/{id}', async () => {
      const policyId = await createPolicy({ project_id: projectId });
      await stamp(`/api/v1/policies/${policyId}`);

      const res = await tenant()
        .put(`/api/v1/policies/${policyId}`)
        .send({ document: DENY_OTHER });

      expectDenial(res);
    });

    test('DELETE /api/v1/policies/{id}', async () => {
      const policyId = await createPolicy({ project_id: projectId });
      await stamp(`/api/v1/policies/${policyId}`);

      expectDenial(await tenant().delete(`/api/v1/policies/${policyId}`));
    });

    test('PUT /api/v1/policies/{id} on an organization policy is refused', async () => {
      const policyId = await createPolicy({ organization_id: organizationId });
      await stamp(`/api/v1/policies/${policyId}`);

      const res = await tenant()
        .put(`/api/v1/policies/${policyId}`)
        .send({ document: DENY_OTHER });

      // An organization check answers FORBIDDEN, not a statement's denial.
      expect(res.status).toBe(403);
      expect(res.body.error.meta.action).toBe('organizations:UpdatePolicy');
    });

    test('PUT /api/v1/policies/{id} on an unstamped organization policy answers', async () => {
      const policyId = await createPolicy({ organization_id: organizationId });

      const res = await tenant()
        .put(`/api/v1/policies/${policyId}`)
        .send({ document: DENY_OTHER });

      expect(res.status).toBe(200);
    });

    test('a read of the stamped record still answers', async () => {
      const policyId = await createPolicy({ project_id: projectId });
      await stamp(`/api/v1/policies/${policyId}`);

      const res = await tenant().get(`/api/v1/policies/${policyId}`);

      expect(res.status).toBe(200);
      expect(res.body.system_tags).toEqual(MANAGED);
    });

    test('the tools/call MCP endpoint', async () => {
      const ruleId = await createIngestionRule();
      await stamp(`/api/v1/ingestion-rules/${ruleId}`);

      const res = await tenant()
        .post('/mcp')
        .set('Content-Type', 'application/json')
        .set('Accept', 'application/json, text/event-stream')
        .send({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'call',
            arguments: {
              name: 'delete-ingestion-rule',
              arguments: { ingestion_rule_id: ruleId },
            },
          },
        });

      expect(res.body.result.isError).toBe(true);
      expect(res.body.result.structuredContent.status).toBe(403);
      expect(res.body.result.structuredContent.error.code).toBe(CODE);
    });
  });

  describe('a formation apply touching a stamped resource', () => {
    const stampedPolicyOf = async (formationId: string) => {
      const read = await tenant().get(`/api/v1/formations/${formationId}`);
      const [resource] = read.body.resources;
      await stamp(`/api/v1/policies/${resource.physical_resource_id}`);
      return resource.physical_resource_id as string;
    };

    test('an update that would change it is refused, the stack unchanged', async () => {
      const formationId = await createFormation();
      const policyId = await stampedPolicyOf(formationId);

      const res = await tenant()
        .put(`/api/v1/formations/${formationId}`)
        .send({ template: formationTemplate(DENY_OTHER) });

      expectDenial(res);
      const policy = await tenant().get(`/api/v1/policies/${policyId}`);
      expect(policy.body.document).toEqual(DENY_ONLY);
    });

    test('a delete that would remove it is refused', async () => {
      const formationId = await createFormation();
      const policyId = await stampedPolicyOf(formationId);

      expectDenial(await tenant().delete(`/api/v1/formations/${formationId}`));
      const policy = await tenant().get(`/api/v1/policies/${policyId}`);
      expect(policy.status).toBe(200);
    });

    test('an unstamped stack updates', async () => {
      const formationId = await createFormation();

      const res = await tenant()
        .put(`/api/v1/formations/${formationId}`)
        .send({ template: formationTemplate(DENY_OTHER) });

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('active');
    });
  });

  describe('the unrestricted credential', () => {
    test('updates a stamped policy the control policy refuses tenants', async () => {
      const policyId = await createPolicy({ project_id: projectId });
      await stamp(`/api/v1/policies/${policyId}`);

      const res = await admin()
        .put(`/api/v1/policies/${policyId}`)
        .send({ document: DENY_OTHER });

      expect(res.status).toBe(200);
      expect(res.body.system_tags).toEqual(MANAGED);
    });

    test('deletes a stamped ingestion rule', async () => {
      const ruleId = await createIngestionRule();
      await stamp(`/api/v1/ingestion-rules/${ruleId}`);

      const res = await admin().delete(`/api/v1/ingestion-rules/${ruleId}`);

      expect(res.status).toBe(204);
    });
  });
});

describe('a system-tag condition on a builtin call', () => {
  let turn: AgentToolTurn;
  let key: string;
  let previousPrefix: string | undefined;

  beforeAll(async () => {
    previousPrefix = process.env[PREFIX_ENV];
    process.env[PREFIX_ENV] = 'naturali_';
    declareDenialCodes({
      codes: parseDenialCodes({
        config: { denial_codes: [{ code: CODE, hint: HINT }] },
        source: 'test',
      }),
    });
    turn = await startAgentToolTurn({ prefix: 'sysdenybuiltin' });
    const policy = await turn.createPolicy(CONTROL);
    const minted = await turn
      .api()
      .post('/api/v1/api-keys')
      .send({
        name: 'managed',
        project_id: turn.projectId,
        policy_ids: [policy],
      });
    expect(minted.status).toBe(201);
    key = minted.body.key;
  });

  afterAll(async () => {
    declareDenialCodes({ codes: new Map() });
    if (previousPrefix === undefined) delete process.env[PREFIX_ENV];
    else process.env[PREFIX_ENV] = previousPrefix;
    await turn.close();
  });

  test('answers the declared code in the tool result', async () => {
    const converter = await turn.createTool();
    const created = await turn
      .api()
      .post('/api/v1/ingestion-rules')
      .send({
        project_id: turn.projectId,
        content_type_glob: 'application/x-sysdeny-builtin',
        tool_id: converter.id,
        policy_ids: await testGrant({ token: turn.adminToken }),
      });
    expect(created.status).toBe(201);
    const rulePath = `/api/v1/ingestion-rules/${created.body.id}`;
    const stamped = await turn
      .api()
      .put(`${rulePath}/system-tags`)
      .send(MANAGED);
    expect(stamped.status).toBe(200);
    const tool = await turn.createTool({
      type: 'builtin',
      execute: undefined,
      parameters: undefined,
      actions: ['delete-ingestion-rule'],
    });
    const agentId = await turn.createAgent({
      tool_bindings: [{ tool_id: tool.id }],
    });

    const res = await authenticatedTestClient(key)
      .post(`/api/v1/agents/${agentId}/generate?wait=true`)
      .send({
        messages: [
          proposeCalls([
            {
              name: `${tool.name}_delete-ingestion-rule`,
              args: { ingestion_rule_id: created.body.id },
            },
          ]),
        ],
      });

    expect(res.status).toBe(200);
    const [result] = JSON.parse(res.body.output.content);
    expect(result.error).toMatchObject({
      code: CODE,
      message: DENIAL.message,
    });
    const rule = await turn.api().get(rulePath);
    expect(rule.status).toBe(200);
  });
});
