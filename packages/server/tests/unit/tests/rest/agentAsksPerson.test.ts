import {
  type AgentToolTurn,
  startAgentToolTurn,
} from '../../fixtures/agentToolTurn';
import { expireDueDecisions } from '../../fixtures/approvalDecisions';
import { pollFor } from '../../fixtures/poll';

// An agent asking a person through the builtin decision tool gets
// `pending_decision` back; the answer, or an expiry the agent reacts to,
// starts the continuation that hands the agent the outcome.

const GO = {
  type: 'predicate',
  name: 'go',
  instructions: 'May the refund go ahead?',
};

type ChatMessage = { role: string; content?: unknown };

describe('An agent asks a person through the builtin decision tool', () => {
  let turn: AgentToolTurn;
  let toolName: string;
  let toolId: string;

  const agentAsking = (extra: Record<string, unknown> = {}) => {
    return turn.createAgent({ tool_bindings: [{ tool_id: toolId }], ...extra });
  };

  const ask = async (agentId: string) => {
    const { id, results } = await turn.generate({
      agentId,
      calls: [
        {
          name: `${toolName}_create-inline-decision`,
          args: {
            project_id: turn.projectId,
            answerer: { type: 'person' },
            questions: [GO],
            input: 'Refund order 42?',
          },
        },
      ],
    });
    return { generationId: id, result: results[0] };
  };

  /** The continuation message the model received carrying `decisionId`. */
  const continuationMessage = (decisionId: string) => {
    return pollFor({
      read: () => {
        return turn.model.requests.flatMap((request) => {
          return (request.messages as ChatMessage[]).filter((message) => {
            return (
              message.role === 'user' &&
              typeof message.content === 'string' &&
              message.content.includes(decisionId) &&
              message.content.includes('"status"')
            );
          });
        });
      },
      pick: ([first]) => {
        return first?.content as string | undefined;
      },
    });
  };

  const resultIn = (message: string): unknown => {
    return JSON.parse(message.slice(message.indexOf('{')));
  };

  beforeAll(async () => {
    turn = await startAgentToolTurn({ prefix: 'askperson' });
    toolName = turn.unique('platform');
    const tool = await turn
      .api()
      .post('/api/v1/tools')
      .send({
        project_id: turn.projectId,
        name: toolName,
        type: 'builtin',
        actions: ['create-inline-decision', 'create-decision'],
      });
    expect(tool.status).toBe(201);
    toolId = tool.body.id;
  });

  afterAll(async () => {
    await turn.close();
  });

  test('the call answers pending_decision and the decision names the generation', async () => {
    const { generationId, result } = await ask(await agentAsking());

    expect(result).toEqual({
      status: 'pending_decision',
      decision_id: expect.stringMatching(/^dec_/),
      expires_at: expect.any(String),
    });
    const decision = await turn
      .api()
      .get(`/api/v1/decisions/${String(result.decision_id)}`);
    expect(decision.status).toBe(200);
    expect(decision.body).toMatchObject({
      status: 'pending',
      source: { type: 'generation', id: generationId },
    });
  });

  test('the answer starts the continuation with the answers', async () => {
    const { result } = await ask(await agentAsking());
    const decisionId = String(result.decision_id);

    const answered = await turn
      .api()
      .post(`/api/v1/decisions/${decisionId}/answer`)
      .send({ answers: [{ name: 'go', probability: 1 }] });
    expect(answered.status).toBe(200);

    expect(resultIn(await continuationMessage(decisionId))).toEqual({
      status: 'completed',
      decision_id: decisionId,
      answers_by_name: answered.body.answers_by_name,
    });
  });

  test('an expiry the agent reacts to starts the continuation', async () => {
    const { result } = await ask(
      await agentAsking({ on_decision_expiry: 'react' })
    );
    const decisionId = String(result.decision_id);

    await expireDueDecisions({ now: new Date(Date.now() + 8 * 86_400_000) });

    expect(resultIn(await continuationMessage(decisionId))).toEqual({
      status: 'expired',
      decision_id: decisionId,
    });
  });

  test('an expiry ends the chain by default', async () => {
    const { generationId, result } = await ask(await agentAsking());
    const decisionId = String(result.decision_id);

    await expireDueDecisions({ now: new Date(Date.now() + 8 * 86_400_000) });

    const expired = await turn.api().get(`/api/v1/decisions/${decisionId}`);
    expect(expired.body.status).toBe('expired');
    const continuations = await turn
      .api()
      .get('/api/v1/generations')
      .query({ initiator_generation_id: generationId });
    expect(continuations.status).toBe(200);
    expect(continuations.body.data).toEqual([]);
  });

  test('a decider answered by a person asked in the turn holds it pending too', async () => {
    const decider = await turn
      .api()
      .post('/api/v1/deciders')
      .send({
        project_id: turn.projectId,
        name: turn.unique('reviewer'),
        answerer: { type: 'person' },
        questions: [GO],
      });
    expect(decider.status).toBe(201);

    const { id: generationId, results } = await turn.generate({
      agentId: await agentAsking(),
      calls: [
        {
          name: `${toolName}_create-decision`,
          args: { decider_id: decider.body.id, input: 'Refund order 42?' },
        },
      ],
    });

    expect(results[0]).toMatchObject({ status: 'pending_decision' });
    const decision = await turn
      .api()
      .get(`/api/v1/decisions/${String(results[0].decision_id)}`);
    expect(decision.body.source).toMatchObject({
      type: 'generation',
      id: generationId,
    });
  });

  test('a decision asked outside a turn has no source', async () => {
    const res = await turn
      .api()
      .post('/api/v1/decisions')
      .send({
        project_id: turn.projectId,
        answerer: { type: 'person' },
        questions: [GO],
        input: 'Refund order 42?',
      });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ status: 'pending', source: null });
  });
});
