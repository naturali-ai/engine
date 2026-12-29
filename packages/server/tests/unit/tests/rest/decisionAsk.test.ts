import { db } from 'src/db';
import { purgeApprovalQuestions } from 'src/lib/channelApprovalReply';

import { approvalAnswer } from '../../fixtures/approvalDecisions';
import {
  KIND_DRIVERS,
  type KindDriver,
} from '../../fixtures/channels/kindDrivers';
import { startLinkFlow, telegram } from '../../fixtures/channels/linkFlow';
import { pollUntil } from '../../fixtures/poll';
import { stubCompletion } from '../../fixtures/stubChatProvider';

/**
 * Approving a held tool call from the chat: whoever may answer the decision
 * asks it there, and only a yes to that question approves it.
 */

const TEXT = 'Refund order 1042? Reply YES to approve.';
const HOUR_MS = 60 * 60 * 1000;

let link: Awaited<ReturnType<typeof startLinkFlow>>;
let flow: typeof link.flow;
let gate: { agent: Record<string, unknown>; name: string };

const gatedAgent = async () => {
  const { project } = flow;
  const name = 'ask_refund';
  const guardrailId = await project.post('/api/v1/guardrails', {
    project_id: project.projectId,
    name: 'ask-sign-off',
    document: { class: 'require_decision' },
  });
  const toolId = await project.post('/api/v1/tools', {
    project_id: project.projectId,
    name,
    type: 'http',
    description: 'Refunds an order.',
    parameters: { type: 'object', properties: {} },
    execute: { url: 'https://example.com/refunds', method: 'POST' },
    guardrail_ids: [guardrailId],
  });
  const policyId = await project.post('/api/v1/policies', {
    name: 'ask-call-tool',
    document: { statement: [{ effect: 'Allow', action: ['tools:CallTool'] }] },
  });
  const agent = {
    run_as: 'agent',
    policy_ids: [policyId],
    tool_bindings: [{ tool_id: toolId }],
    max_steps: 3,
  };
  return { agent, name };
};

/** The model proposes the refund when told to, and echoes anything else. */
const proposeRefunds = () => {
  flow.answerWith(({ request, text }) => {
    if (request.messages.at(-1)?.role === 'tool') {
      return stubCompletion({ content: 'Waiting for your approval.' });
    }
    if (text.startsWith('Approval decision')) {
      return stubCompletion({ content: 'It is settled.' });
    }
    if (text !== 'Refund it') {
      return stubCompletion({ content: `You said: ${text}` });
    }
    return stubCompletion({
      toolCalls: [{ id: 'call_ask', name: gate.name, arguments: '{}' }],
    });
  });
};

const decisionOf = async (id: string) => {
  const res = await flow.project.admin.get(`/api/v1/decisions/${id}`);
  expect(res.status).toBe(200);
  return res.body;
};

const ask = (id: string, body: object = { text: TEXT }) => {
  return flow.project.admin.post(`/api/v1/decisions/${id}/ask`).send(body);
};

const settledDeliveries = () => {
  return pollUntil({
    read: () => {
      return db.ChannelDelivery.count({ where: { status: 'pending' } });
    },
    done: (pending) => {
      return pending === 0;
    },
  });
};

/** Asks it and waits for the chat to have read the question. */
const asked = async (id: string): Promise<void> => {
  const res = await ask(id);
  expect(res.status).toBe(201);
  expect(res.body.decision_id).toBe(id);
  const inMs = Date.parse(res.body.expires_at) - Date.now();
  expect(inMs).toBeGreaterThan(9 * 60_000);
  expect(inMs).toBeLessThanOrEqual(10 * 60_000);
  await settledDeliveries();
};

/** A chat whose turn proposed a refund, held by a pending decision. */
const heldChat = async (driver: KindDriver = telegram) => {
  const chat = await link.startChat({ driver, agent: gate.agent });
  expect(await chat.say('Refund it')).toEqual(['Waiting for your approval.']);
  const listed = await flow.project.admin
    .get('/api/v1/decisions')
    .query({ project_id: flow.project.projectId, status: 'pending' });
  const decisionId: string = listed.body.data[0].id;
  return { ...chat, decisionId };
};

/** A held chat of an account, which the word can unlink. */
const heldLinkedChat = async () => {
  const actor = await link.createActor();
  const chat = await link.startChat({ agent: gate.agent });
  await chat.say('hello');
  const { id } = await link.addressOf(chat.identifier);
  const bound = await flow.project.admin
    .patch(`/api/v1/addresses/${id}`)
    .send({ actor_id: actor });
  expect(bound.status).toBe(200);
  await chat.say('Refund it');
  const listed = await flow.project.admin
    .get('/api/v1/decisions')
    .query({ project_id: flow.project.projectId, status: 'pending' });
  return { ...chat, actor, decisionId: listed.body.data[0].id as string };
};

const completed = (id: string) => {
  return pollUntil({
    read: async () => {
      return (await decisionOf(id)).status;
    },
    done: (status) => {
      return status === 'completed';
    },
  });
};

/** Waits for the Telegram chat's latest line to be `line`. */
const chatReads = (line: string) => {
  return pollUntil({
    read: () => {
      return flow.posts(telegram).at(-1)?.text;
    },
    done: (text) => {
      return text === line;
    },
  });
};

beforeAll(async () => {
  link = await startLinkFlow({ prefix: 'chask' });
  flow = link.flow;
  gate = await gatedAgent();
});

afterAll(async () => {
  await link.stop();
});

beforeEach(async () => {
  await db.ChannelApprovalQuestion.destroy({ where: {} });
  flow.reset();
  proposeRefunds();
});

describe.each(KIND_DRIVERS)('an approval asked in a $kind chat', (driver) => {
  test('is given by a yes, once, and the chat reads what came of it', async () => {
    const chat = await heldChat(driver);
    await asked(chat.decisionId);
    const before = flow.posts(driver).length;
    expect(flow.posts(driver).at(-1)?.text).toBe(TEXT);

    await chat.write({ text: 'Yes!', person: chat.person });
    await completed(chat.decisionId);

    const { actor_id: actorId } = await link.addressOf(chat.identifier);
    expect(await decisionOf(chat.decisionId)).toMatchObject({
      status: 'completed',
      answers_by_name: { approval: { approved: true } },
      answered_by: { acts_for: { type: 'actor', id: actorId } },
    });
    await pollUntil({
      read: () => {
        return flow.posts(driver).slice(before);
      },
      done: (posts) => {
        return posts.length === 1;
      },
    });
    expect(flow.posts(driver).at(-1)?.text).toBe('It is settled.');
    expect(await chat.say('yes')).toEqual(['You said: yes']);
  });
});

describe('a yes approves nothing', () => {
  test('when nothing was asked', async () => {
    const chat = await heldChat();

    expect(await chat.say('yes')).toEqual(['You said: yes']);
    expect((await decisionOf(chat.decisionId)).status).toBe('pending');
  });

  test('after another message, which the agent reads', async () => {
    const chat = await heldChat();
    await asked(chat.decisionId);

    expect(await chat.say('what is it?')).toEqual(['You said: what is it?']);
    expect(await chat.say('yes')).toEqual(['You said: yes']);
    expect((await decisionOf(chat.decisionId)).status).toBe('pending');
  });

  test('from another person', async () => {
    const chat = await heldChat();
    await asked(chat.decisionId);
    const other = chat.chatOf(chat.person + 100_000);

    expect(await other.say('yes')).toEqual(['You said: yes']);
    expect((await decisionOf(chat.decisionId)).status).toBe('pending');
  });

  test('once the question is over', async () => {
    const chat = await heldChat();
    await asked(chat.decisionId);
    await db.ChannelApprovalQuestion.update(
      { expiresAt: new Date(Date.now() - 1000) },
      { where: {} }
    );

    expect(await chat.say('yes')).toEqual(['You said: yes']);
    expect((await decisionOf(chat.decisionId)).status).toBe('pending');
  });

  test('once the chat speaks as another actor', async () => {
    const chat = await heldChat();
    await asked(chat.decisionId);
    const { id } = await link.addressOf(chat.identifier);
    const actor = await link.createActor();
    const bound = await flow.project.admin
      .patch(`/api/v1/addresses/${id}`)
      .send({ actor_id: actor });
    expect(bound.status).toBe(200);

    await chat.say('yes');
    expect((await decisionOf(chat.decisionId)).status).not.toBe('completed');
  });

  test('to what was rejected meanwhile', async () => {
    const chat = await heldChat();
    await asked(chat.decisionId);
    const rejected = await flow.project.admin
      .post(`/api/v1/decisions/${chat.decisionId}/answer`)
      .send(approvalAnswer({ approved: false, reason: 'no' }));
    expect(rejected.status).toBe(200);
    await chatReads('It is settled.');

    expect(await chat.say('yes')).toEqual(['You said: yes']);
    expect((await decisionOf(chat.decisionId)).answers_by_name).toMatchObject({
      approval: { approved: false },
    });
  });
});

describe('asking', () => {
  test('again replaces the question', async () => {
    const chat = await heldChat();
    await asked(chat.decisionId);
    await asked(chat.decisionId);

    expect(await db.ChannelApprovalQuestion.count()).toBe(1);
    await chat.write({ text: 'sim', person: chat.person });
    await completed(chat.decisionId);
    await chatReads('It is settled.');
    expect(await db.ChannelApprovalQuestion.count()).toBe(0);
  });

  test('ends whether to unlink the chat, so a yes approves alone', async () => {
    const chat = await heldLinkedChat();
    await chat.say('UNLINK');
    await asked(chat.decisionId);

    await chat.write({ text: 'yes', person: chat.person });
    await completed(chat.decisionId);
    await chatReads('It is settled.');
    const address = await link.addressOf(chat.identifier);
    expect(address.actor_id).toBe(chat.actor);
  });

  test('ends with the word that unlinks the chat', async () => {
    const chat = await heldLinkedChat();
    await asked(chat.decisionId);
    await chat.say('UNLINK');
    await chat.say('no');

    expect(await chat.say('yes')).toEqual(['You said: yes']);
    expect((await decisionOf(chat.decisionId)).status).toBe('pending');
  });

  test('is refused for a settled decision, a channel turned off and no text', async () => {
    const chat = await heldChat();
    expect((await ask(chat.decisionId, {})).status).toBe(400);
    expect((await ask(chat.decisionId, { text: '' })).status).toBe(400);

    const off = await flow.project.admin
      .patch(`/api/v1/channels/${chat.channelId}`)
      .send({ active: false });
    expect(off.status).toBe(200);
    const asking = await ask(chat.decisionId);
    expect(asking.status).toBe(409);
    expect(asking.body.error.code).toBe('DECISION_NOT_ASKABLE');

    await flow.project.admin
      .post(`/api/v1/decisions/${chat.decisionId}/answer`)
      .send(approvalAnswer({ approved: true }));
    await chatReads('It is settled.');
    const settled = await ask(chat.decisionId);
    expect(settled.status).toBe(409);
    expect(settled.body.error.code).toBe('DECISION_NOT_PENDING');
  });

  test('is refused for a call no chat proposed', async () => {
    const { project } = flow;
    const agentId = await flow.createModelAgent(gate.agent);
    const generated = await project.admin
      .post(`/api/v1/agents/${agentId}/generate?wait=true`)
      .send({
        messages: [{ role: 'user', content: 'Refund it' }],
      });
    expect(generated.status).toBe(200);
    const listed = await project.admin
      .get('/api/v1/decisions')
      .query({ project_id: project.projectId, status: 'pending' });
    const asking = await ask(listed.body.data[0].id);
    expect(asking.status).toBe(409);
    expect(asking.body.error.code).toBe('DECISION_NOT_ASKABLE');
  });

  test('leaves nothing once its time is over', async () => {
    const chat = await heldChat();
    await asked(chat.decisionId);

    expect(await purgeApprovalQuestions()).toBe(0);
    expect(
      await purgeApprovalQuestions({ now: new Date(Date.now() + HOUR_MS) })
    ).toBe(1);
  });
});
