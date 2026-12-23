import {
  type AgentToolTurn,
  startAgentToolTurn,
} from '../../fixtures/agentToolTurn';
import { approvalAnswer } from '../../fixtures/approvalDecisions';
import { pollFor } from '../../fixtures/poll';

// A held agent call asks the deciders its guardrails name before a person:
// every machine approving runs the call in the turn, a refusal answers it
// `rejected`, and a person's step answers it `pending_decision`.

describe('POST /api/v1/agents/:agent_id/generate — guardrail deciders', () => {
  let turn: AgentToolTurn;
  let policyId: string;

  beforeAll(async () => {
    turn = await startAgentToolTurn({ prefix: 'agentdecider' });
    policyId = await turn.createPolicy({
      statement: [{ effect: 'Allow', action: ['tools:CallTool'] }],
    });
  });

  beforeEach(() => {
    turn.target.reset();
  });

  afterAll(async () => {
    await turn.close();
  });

  /** A decider whose tool answers `answer` to the held call. */
  const machineDecider = async (answer: Record<string, unknown>) => {
    const tool = await turn.createTool({ parameters: undefined });
    turn.target.reply(`/${tool.name}`, {
      body: { answers: [{ type: 'approval', name: 'approval', ...answer }] },
    });
    const res = await turn
      .api()
      .post('/api/v1/deciders')
      .send({
        project_id: turn.projectId,
        policy_ids: [policyId],
        name: turn.unique('approver'),
        answerer: { type: 'tool', id: tool.id },
        questions: [
          { type: 'approval', name: 'approval', instructions: 'Run it?' },
        ],
      });
    expect(res.status).toBe(201);
    return { deciderId: res.body.id as string, path: `/${tool.name}` };
  };

  const gated = async (guardrails: Array<string | null>) => {
    const guardrailIds: string[] = [];
    for (const deciderId of guardrails) {
      guardrailIds.push(
        await turn.createGuardrail(
          { class: 'require_decision' },
          deciderId ? { decider_id: deciderId } : {}
        )
      );
    }
    const tool = await turn.createTool({ guardrail_ids: guardrailIds });
    const agentId = await turn.createAgent({
      tool_bindings: [{ tool_id: tool.id }],
    });
    return { ...tool, agentId };
  };

  test('a machine approving runs the call in the turn', async () => {
    const decider = await machineDecider({ approved: true });
    const tool = await gated([decider.deciderId]);

    const { results } = await turn.generate({
      agentId: tool.agentId,
      calls: [{ name: tool.name, args: { amount: 7 } }],
    });

    expect(results).toEqual([{ ok: true }]);
    expect(turn.target.bodiesAt(`/${tool.name}`)).toEqual([{ amount: 7 }]);
    expect(turn.target.bodiesAt(decider.path)).toHaveLength(1);
  });

  test('a machine refusing answers the call rejected', async () => {
    const decider = await machineDecider({ approved: false, reason: 'no' });
    const tool = await gated([decider.deciderId]);

    const { results } = await turn.generate({
      agentId: tool.agentId,
      calls: [{ name: tool.name, args: { amount: 7 } }],
    });

    expect(results).toEqual([
      {
        status: 'rejected',
        decision_id: expect.stringMatching(/^dec_/),
        reason: 'no',
      },
    ]);
    expect(turn.target.bodiesAt(`/${tool.name}`)).toHaveLength(0);
  });

  test('a person left after the machine holds the call pending', async () => {
    const decider = await machineDecider({ approved: true });
    const tool = await gated([null, decider.deciderId]);

    const { results } = await turn.generate({
      agentId: tool.agentId,
      calls: [{ name: tool.name, args: { amount: 7 } }],
    });

    expect(results[0]).toMatchObject({ status: 'pending_decision' });
    expect(turn.target.bodiesAt(decider.path)).toHaveLength(1);
    expect(turn.target.bodiesAt(`/${tool.name}`)).toHaveLength(0);
    const held = await turn
      .api()
      .get(`/api/v1/decisions/${String(results[0].decision_id)}`);
    expect(held.body).toMatchObject({ status: 'pending', decider_id: null });
  });

  test('each approval opens the next, and the last runs the call', async () => {
    const person = await turn
      .api()
      .post('/api/v1/deciders')
      .send({
        project_id: turn.projectId,
        policy_ids: [policyId],
        name: turn.unique('reviewer'),
        answerer: { type: 'person' },
        questions: [
          { type: 'approval', name: 'approval', instructions: 'Run it?' },
        ],
      });
    expect(person.status).toBe(201);
    const tool = await gated([null, person.body.id]);

    const { results } = await turn.generate({
      agentId: tool.agentId,
      calls: [{ name: tool.name, args: { amount: 7 } }],
    });
    const firstId = String(results[0].decision_id);
    const first = await turn.api().get(`/api/v1/decisions/${firstId}`);
    expect(first.body.decider_id).toBe(person.body.id);

    const approve = (id: string) => {
      return turn
        .api()
        .post(`/api/v1/decisions/${id}/answer`)
        .send(approvalAnswer({ approved: true }));
    };
    expect((await approve(firstId)).status).toBe(200);
    expect(turn.target.bodiesAt(`/${tool.name}`)).toHaveLength(0);

    // The next step is asked from the queue, after the answer.
    const second = await pollFor({
      read: () => {
        return turn
          .api()
          .get(`/api/v1/decisions?project_id=${turn.projectId}&status=pending`);
      },
      pick: (pending) => {
        return pending.body.data.find(
          (decision: { source: { id: string } | null; id: string }) => {
            return (
              decision.id !== firstId &&
              decision.source?.id === first.body.source.id
            );
          }
        );
      },
    });
    expect(second).toMatchObject({ decider_id: null });

    expect((await approve(second.id)).status).toBe(200);
    const ran = await pollFor({
      read: () => {
        return turn.target.bodiesAt(`/${tool.name}`);
      },
      pick: (bodies) => {
        return bodies.length > 0 ? bodies : undefined;
      },
    });
    expect(ran).toEqual([{ amount: 7 }]);
  });
});
