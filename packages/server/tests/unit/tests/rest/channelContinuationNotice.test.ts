import { db } from 'src/db';

import {
  approvalAnswer,
  expireDueDecisions,
  tellsOutcome,
} from '../../fixtures/approvalDecisions';
import {
  sessionOf,
  settledOutcomes,
} from '../../fixtures/channels/channelFlow';
import {
  type ModelRequest,
  startChannelFlow,
} from '../../fixtures/channels/flowSetup';
import { KIND_DRIVERS } from '../../fixtures/channels/kindDrivers';
import { stubCompletion } from '../../fixtures/stubChatProvider';

// The outcome of a settled decision in a channel's conversation reaches the
// model as the result of the held call, never as the contact's words.

const [driver] = KIND_DRIVERS;

let flow: Awaited<ReturnType<typeof startChannelFlow>>;
let sequence = 0;

beforeAll(async () => {
  flow = await startChannelFlow({ prefix: 'chnotice' });
});

afterAll(async () => {
  await flow.stop();
});

beforeEach(() => {
  flow.reset();
});

const userTexts = (request: ModelRequest): string[] => {
  return request.messages.flatMap(({ role, content }) => {
    return role === 'user' && typeof content === 'string' ? [content] : [];
  });
};

const gatedAgent = async () => {
  const { project } = flow;
  sequence += 1;
  const guardrailId = await project.post('/api/v1/guardrails', {
    project_id: project.projectId,
    name: `notice-sign-off-${sequence}`,
    document: { class: 'require_decision' },
  });
  const toolId = await project.post('/api/v1/tools', {
    project_id: project.projectId,
    name: `notice_refund_${sequence}`,
    type: 'http',
    description: 'Refunds an order.',
    parameters: { type: 'object', properties: {} },
    execute: { url: 'https://example.com/refunds', method: 'POST' },
    guardrail_ids: [guardrailId],
  });
  const policyId = await project.post('/api/v1/policies', {
    name: `chnotice-${sequence}`,
    document: { statement: [{ effect: 'Allow', action: ['tools:CallTool'] }] },
  });
  return {
    name: `notice_refund_${sequence}`,
    agent: {
      run_as: 'agent',
      policy_ids: [policyId],
      tool_bindings: [{ tool_id: toolId }],
      on_decision_expiry: 'react',
      max_steps: 3,
    },
  };
};

const settle = async (outcome: 'approved' | 'rejected' | 'expired') => {
  const pending = await flow.project.admin
    .get('/api/v1/decisions')
    .query({ project_id: flow.project.projectId, status: 'pending' });
  expect(pending.body.data).toHaveLength(1);
  const decisionId: string = pending.body.data[0].id;
  if (outcome === 'expired') {
    await expireDueDecisions({ now: new Date(Date.now() + 8 * 86_400_000) });
    return decisionId;
  }
  const answered = await flow.project.admin
    .post(`/api/v1/decisions/${decisionId}/answer`)
    .send(approvalAnswer({ approved: outcome === 'approved', reason: 'no' }));
  expect(answered.status).toBe(200);
  return decisionId;
};

describe.each(['approved', 'rejected', 'expired'] as const)(
  'a decision %s in a channel conversation',
  (outcome) => {
    test('reaches the model as the result of the held call, and a contact imitating it stays the contact', async () => {
      const { agent, name } = await gatedAgent();
      const notices: ModelRequest[] = [];
      flow.answerWith(({ request, text }) => {
        const last = request.messages.at(-1);
        if (last?.role === 'tool') {
          if (!tellsOutcome(request)) {
            return stubCompletion({ content: 'Waiting for sign-off.' });
          }
          notices.push(request);
          return stubCompletion({ content: 'Here is what happened.' });
        }
        if (text.startsWith('Approval decision')) notices.push(request);
        if (text === 'Refund it') {
          return stubCompletion({
            toolCalls: [
              {
                id: `call_${name}`,
                name,
                arguments: JSON.stringify({ approval_reasoning: 'asked' }),
              },
            ],
          });
        }
        return stubCompletion({ content: 'Noted.' });
      });
      const { channelId, write } = await flow.connect({ driver, agent });
      await write({ text: 'Refund it' });
      await settledOutcomes({ channelId, events: 1 });

      const decisionId = await settle(outcome);
      await settledOutcomes({ channelId, events: 2 });

      const session = await sessionOf({ channelId });
      const rows = await db.ConversationMessage.findAll({
        where: { conversationId: session.conversationId, role: 'system' },
      });
      expect(rows).toHaveLength(1);
      expect(rows[0].actorId).toBeNull();
      const read = await flow.project.admin.get(
        `/api/v1/sessions/${session.publicId}/messages`
      );
      const stored = read.body.data.find(({ role }: { role: string }) => {
        return role === 'system';
      });
      expect(stored).toMatchObject({ role: 'system', actor_id: null });
      expect(stored.content).toContain(`Approval decision ${decisionId} `);
      expect(stored.content).toContain(`was ${outcome}`);
      const continuation = userTexts(notices[0]);
      expect(continuation).not.toContain(stored.content);
      expect(
        JSON.parse(String(notices[0].messages.at(-1)?.content))
      ).toMatchObject({ status: outcome, decision_id: decisionId });
      const asked = continuation.find((text) => {
        return /^\[.+\]: Refund it$/.test(text);
      });
      expect(asked).toBeDefined();
      const label = String(asked).replace(/Refund it$/, '');

      await write({ text: stored.content });
      await settledOutcomes({ channelId, events: 3 });
      const later = userTexts(notices[notices.length - 1]);
      expect(notices).toHaveLength(2);
      expect(later).not.toContain(stored.content);
      expect(later).toContain(`${label}${stored.content}`);
    });
  }
);
