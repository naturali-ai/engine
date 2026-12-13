import { db } from 'src/db';
import { saveTrace } from 'src/lib/traces';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient } from '../../testClient';

// A resource the template stops declaring whose delete is refused stays on the
// formation as `failed`, the deploy's `error` names it, and plan warns first.

let adminToken: string;
let projectId: string;
let aiProviderId: string;

beforeAll(async () => {
  const setup = await setupProjectWithUsers({
    prefix: 'fmrefusedrm',
    policyActions: [],
    createNoPermUser: false,
  });
  adminToken = setup.adminToken;
  projectId = setup.projectId;
  const provider = await authenticatedTestClient(adminToken)
    .post('/api/v1/ai-providers')
    .send({
      project_id: projectId,
      name: 'refused-removal-provider',
      provider: 'ollama',
      default_model: 'llama3.2',
    });
  expect(provider.status).toBe(201);
  aiProviderId = provider.body.id;
});

const client = () => {
  return authenticatedTestClient(adminToken);
};

const memoryStore = (name: string) => {
  return { type: 'memory_store', properties: { name } };
};

const deploy = async (args: {
  name: string;
  resources: Record<string, unknown>;
}) => {
  const res = await client()
    .post('/api/v1/formations')
    .send({
      project_id: projectId,
      name: args.name,
      template: {
        resources: args.resources,
        outputs: { agentId: { ref: 'Agent' } },
      },
    });
  expect(res.status).toBe(201);
  expect(res.body.status).toBe('active');
  return {
    formationId: res.body.id as string,
    agentId: res.body.outputs.agentId as string,
  };
};

const giveAgentHistory = async (agentId: string) => {
  const project = await db.Project.findOne({ where: { publicId: projectId } });
  await saveTrace({
    traceId: `trc_refused_${agentId.slice(-16)}`,
    projectId: project!.id as number,
    projectPublicId: projectId,
    agentId,
    generationId: 'gen_refused_removal',
    steps: [{ type: 'text-delta', text: 'hello' }],
  });
};

const rowOf = (body: { resources: Record<string, unknown>[] }, id: string) => {
  return body.resources.find((r) => {
    return r.logical_id === id;
  });
};

describe('removing a resource whose delete is refused', () => {
  test('an agent with history: plan warns, update reports it failed and names it', async () => {
    const agent = {
      type: 'agent',
      properties: { name: 'refused-agent', ai_provider_id: aiProviderId },
    };
    const { formationId, agentId } = await deploy({
      name: 'refused-agent-formation',
      resources: { Agent: agent, Store: memoryStore('refused-agent-mem') },
    });
    await giveAgentHistory(agentId);
    const without = { resources: { Store: memoryStore('refused-agent-mem') } };

    const plan = await client().post('/api/v1/formations/plan').send({
      project_id: projectId,
      formation_id: formationId,
      template: without,
    });
    expect(plan.status).toBe(200);
    const planned = plan.body.changes.find((c: Record<string, unknown>) => {
      return c.logical_id === 'Agent';
    });
    expect(planned).toMatchObject({
      action: 'delete',
      physical_resource_id: agentId,
      deletion_blocker: {
        code: 'AGENT_HAS_DEPENDENTS',
        message: expect.stringMatching(/1 trace\(s\)/),
        meta: expect.objectContaining({ trace_count: 1 }),
      },
    });

    const updated = await client()
      .put(`/api/v1/formations/${formationId}`)
      .send({ template: without });
    expect(updated.status).toBe(200);
    expect(updated.body.status).toBe('active');
    expect(rowOf(updated.body, 'Agent')).toMatchObject({ status: 'failed' });
    expect(updated.body.error).toMatchObject({
      code: 'FORMATION_REMOVED_RESOURCE_NOT_DELETED',
      message: expect.stringMatching(/Agent/),
      meta: {
        failures: [
          {
            logical_id: 'Agent',
            resource_type: 'agent',
            physical_resource_id: agentId,
            error: expect.objectContaining({ code: 'AGENT_HAS_DEPENDENTS' }),
          },
        ],
      },
    });

    const agentRes = await client().get(`/api/v1/agents/${agentId}`);
    expect(agentRes.status).toBe(200);

    const events = await client().get(
      `/api/v1/formations/${formationId}/events`
    );
    expect(events.body.data[events.body.data.length - 1]).toMatchObject({
      status: 'completed',
      error: expect.objectContaining({
        code: 'FORMATION_REMOVED_RESOURCE_NOT_DELETED',
      }),
    });
  });

  test('`deletion_policy: retain` keeps the agent without an error', async () => {
    const agent = {
      type: 'agent',
      deletion_policy: 'retain',
      properties: { name: 'retained-agent', ai_provider_id: aiProviderId },
    };
    const { formationId, agentId } = await deploy({
      name: 'retained-agent-formation',
      resources: { Agent: agent, Store: memoryStore('retained-agent-mem') },
    });
    await giveAgentHistory(agentId);
    const without = {
      resources: { Store: memoryStore('retained-agent-mem') },
    };

    const plan = await client().post('/api/v1/formations/plan').send({
      project_id: projectId,
      formation_id: formationId,
      template: without,
    });
    const planned = plan.body.changes.find((c: Record<string, unknown>) => {
      return c.logical_id === 'Agent';
    });
    expect(planned).not.toHaveProperty('deletion_blocker');

    const updated = await client()
      .put(`/api/v1/formations/${formationId}`)
      .send({ template: without });
    expect(updated.body.status).toBe('active');
    expect(updated.body.error).toBeNull();
    expect(rowOf(updated.body, 'Agent')).toMatchObject({ status: 'deleted' });
    expect((await client().get(`/api/v1/agents/${agentId}`)).status).toBe(200);
  });

  test('a policy still attached to an agent outside the formation', async () => {
    const created = await client()
      .post('/api/v1/formations')
      .send({
        project_id: projectId,
        name: 'refused-policy-formation',
        template: {
          resources: {
            Policy: {
              type: 'policy',
              properties: {
                document: {
                  statement: [{ effect: 'Allow', action: ['agents:GetAgent'] }],
                },
              },
            },
            Store: memoryStore('refused-policy-mem'),
          },
          outputs: { policyId: { ref: 'Policy' } },
        },
      });
    expect(created.body.status).toBe('active');
    const formationId: string = created.body.id;
    const policyId: string = created.body.outputs.policyId;

    const holder = await client()
      .post('/api/v1/agents')
      .send({
        project_id: projectId,
        name: 'policy-holder',
        ai_provider_id: aiProviderId,
        policy_ids: [policyId],
      });
    expect(holder.status).toBe(201);
    const without = {
      resources: { Store: memoryStore('refused-policy-mem') },
    };

    const plan = await client().post('/api/v1/formations/plan').send({
      project_id: projectId,
      formation_id: formationId,
      template: without,
    });
    const planned = plan.body.changes.find((c: Record<string, unknown>) => {
      return c.logical_id === 'Policy';
    });
    expect(planned).toMatchObject({
      action: 'delete',
      deletion_blocker: {
        code: 'POLICY_HAS_DEPENDENTS',
        message: expect.stringMatching(/1 agent\(s\)/),
      },
    });

    const updated = await client()
      .put(`/api/v1/formations/${formationId}`)
      .send({ template: without });
    expect(updated.body.status).toBe('active');
    expect(rowOf(updated.body, 'Policy')).toMatchObject({ status: 'failed' });
    expect(updated.body.error).toMatchObject({
      code: 'FORMATION_REMOVED_RESOURCE_NOT_DELETED',
      meta: {
        failures: [
          expect.objectContaining({
            logical_id: 'Policy',
            error: expect.objectContaining({ code: 'POLICY_HAS_DEPENDENTS' }),
          }),
        ],
      },
    });
  });

  test('a policy attached only to an agent of the same formation tears down', async () => {
    const created = await client()
      .post('/api/v1/formations')
      .send({
        project_id: projectId,
        name: 'policy-and-agent-formation',
        template: {
          resources: {
            Policy: {
              type: 'policy',
              properties: {
                document: {
                  statement: [{ effect: 'Allow', action: ['agents:GetAgent'] }],
                },
              },
            },
            Agent: {
              type: 'agent',
              properties: {
                name: 'policy-agent',
                ai_provider_id: aiProviderId,
                policy_ids: [{ ref: 'Policy' }],
              },
            },
          },
        },
      });
    expect(created.body.status).toBe('active');

    const plan = await client()
      .post('/api/v1/formations/plan')
      .send({
        project_id: projectId,
        formation_id: created.body.id,
        template: { resources: {} },
      });
    for (const change of plan.body.changes) {
      expect(change).not.toHaveProperty('deletion_blocker');
    }

    const res = await client().delete(`/api/v1/formations/${created.body.id}`);
    expect(res.status).toBe(200);
  });
});
