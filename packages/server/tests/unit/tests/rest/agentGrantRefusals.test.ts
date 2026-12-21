import {
  type AgentToolTurn,
  startAgentToolTurn,
} from '../../fixtures/agentToolTurn';
import { approvalAnswer } from '../../fixtures/approvalDecisions';
import { pollUntil } from '../../fixtures/poll';

/**
 * An agent's grant is checked when a tool is called, never when the agent is
 * written. A call its grant refuses reaches the model as the tool's error and
 * files one project exception per agent, tool and missing action.
 */
describe("a tool call refused under the agent's grant", () => {
  let turn: AgentToolTurn;

  const grantRefusals = async (agentId: string) => {
    const res = await turn.api().get('/api/v1/exceptions').query({
      project_id: turn.projectId,
      kind: 'agent_grant_refused',
    });
    expect(res.status).toBe(200);
    return res.body.data.filter((item: { agent_id: string }) => {
      return item.agent_id === agentId;
    });
  };

  /** A policy allowing only an action no tool call needs. */
  const unrelatedGrant = () => {
    return turn.createPolicy({
      statement: [{ effect: 'Allow', action: ['tools:ListTools'] }],
    });
  };

  const approve = async (decisionId: string) => {
    const res = await turn
      .api()
      .post(`/api/v1/decisions/${decisionId}/answer`)
      .send(approvalAnswer({ approved: true }));
    expect(res.status).toBe(200);
  };

  beforeAll(async () => {
    turn = await startAgentToolTurn({ prefix: 'grantrefusal' });
  });

  afterAll(async () => {
    await turn.close();
  });

  test('opens one exception per agent, tool and action', async () => {
    const tool = await turn.createTool();
    const agentId = await turn.createAgent({
      tool_bindings: [{ tool_id: tool.id }],
      policy_ids: [
        await turn.createPolicy({
          statement: [{ effect: 'Allow', action: ['tools:ListTools'] }],
        }),
      ],
    });

    for (const _ of [1, 2]) {
      const { results } = await turn.generate({
        agentId,
        calls: [{ name: tool.name, args: { amount: 1 } }],
      });
      expect(results[0]).toMatchObject({
        status: 403,
        error: { meta: { action: 'tools:CallTool' } },
      });
    }

    const items = await grantRefusals(agentId);
    expect(items).toEqual([
      expect.objectContaining({
        kind: 'agent_grant_refused',
        status: 'open',
        occurrence_count: 2,
        agent_id: agentId,
        title: expect.stringContaining('tools:CallTool'),
        detail: expect.objectContaining({
          tool_id: tool.id,
          action: 'tools:CallTool',
        }),
      }),
    ]);
  });

  test('a call the grant allows files nothing', async () => {
    const tool = await turn.createTool();
    const agentId = await turn.createAgent({
      tool_bindings: [{ tool_id: tool.id }],
    });

    const { results } = await turn.generate({
      agentId,
      calls: [{ name: tool.name, args: { amount: 1 } }],
    });

    expect(results[0]).toEqual({ ok: true });
    expect(await grantRefusals(agentId)).toEqual([]);
  });

  test('a search-knowledge grant without embeddings deploys, and its first search names the embedding', async () => {
    const tool = await turn.createTool({
      type: 'builtin',
      execute: undefined,
      parameters: undefined,
      actions: ['search-knowledge'],
    });
    const agentId = await turn.createAgent({
      tool_bindings: [{ tool_id: tool.id }],
      policy_ids: [
        await turn.createPolicy({
          statement: [
            {
              effect: 'Allow',
              action: ['knowledge:SearchKnowledge', 'tools:CallTool'],
            },
          ],
        }),
      ],
    });

    const { results } = await turn.generate({
      agentId,
      calls: [
        { name: `${tool.name}_search-knowledge`, args: { query: 'refunds' } },
      ],
    });

    expect(results[0]).toMatchObject({
      status: 403,
      error: { meta: { action: 'embeddings:CreateEmbeddings' } },
    });
    expect(await grantRefusals(agentId)).toEqual([
      expect.objectContaining({
        title: expect.stringContaining('embeddings:CreateEmbeddings'),
        detail: expect.objectContaining({
          action: 'embeddings:CreateEmbeddings',
        }),
      }),
    ]);
  });

  test('a call approved by a decision and refused under the grant opens the same exception', async () => {
    const guardrailId = await turn.createGuardrail({
      class: 'require_decision',
    });
    const tool = await turn.createTool({ guardrail_ids: [guardrailId] });
    const agentId = await turn.createAgent({
      tool_bindings: [{ tool_id: tool.id }],
      policy_ids: [await unrelatedGrant()],
    });

    for (const occurrence of [1, 2]) {
      const { results } = await turn.generate({
        agentId,
        calls: [{ name: tool.name, args: { amount: 1 } }],
      });
      expect(results[0]).toMatchObject({ status: 'pending_decision' });
      await approve(results[0].decision_id as string);
      await pollUntil({
        read: () => {
          return grantRefusals(agentId);
        },
        done: (items) => {
          return items[0]?.occurrence_count === occurrence;
        },
      });
    }

    expect(await grantRefusals(agentId)).toEqual([
      expect.objectContaining({
        occurrence_count: 2,
        detail: expect.objectContaining({
          tool_id: tool.id,
          action: 'tools:CallTool',
        }),
      }),
    ]);
    expect(turn.target.bodiesAt(`/${tool.name}`)).toEqual([]);
  });

  test('a write_memory refused under the grant opens the exception', async () => {
    const store = await turn
      .api()
      .post('/api/v1/memory-stores')
      .send({ project_id: turn.projectId, name: turn.unique('notes') });
    expect(store.status).toBe(201);
    const agentId = await turn.createAgent({
      knowledge_config: { write_memory_store_id: store.body.id },
      policy_ids: [await unrelatedGrant()],
    });

    for (const _ of [1, 2]) {
      const { results } = await turn.generate({
        agentId,
        calls: [
          { name: 'write_memory', args: { content: 'Refunds take 14 days.' } },
        ],
      });
      expect(results[0]).toMatchObject({
        status: 403,
        error: { meta: { action: 'memories:CreateMemory' } },
      });
    }

    expect(await grantRefusals(agentId)).toEqual([
      expect.objectContaining({
        occurrence_count: 2,
        title: expect.stringContaining('memories:CreateMemory'),
        detail: expect.objectContaining({
          tool_id: 'native:write_memory',
          action: 'memories:CreateMemory',
        }),
      }),
    ]);
  });
});
