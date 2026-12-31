import { Op } from '@ttoss/postgresdb';
import { db } from 'src/db';

import { approvalAnswer, tellsOutcome } from '../../fixtures/approvalDecisions';
import {
  sessionOf,
  settledOutcomes,
} from '../../fixtures/channels/channelFlow';
import {
  type ModelRequest,
  startChannelFlow,
} from '../../fixtures/channels/flowSetup';
import { KIND_DRIVERS } from '../../fixtures/channels/kindDrivers';
import { holdsThroughout, pollUntil } from '../../fixtures/poll';
import { secretSentinel } from '../../fixtures/secretSentinel';
import { stubCompletion } from '../../fixtures/stubChatProvider';

// What a contact's turn may do in a session, and what a decision's credential
// leaves behind.

const [driver] = KIND_DRIVERS;

let flow: Awaited<ReturnType<typeof startChannelFlow>>;
let sequence = 0;

beforeAll(async () => {
  flow = await startChannelFlow({ prefix: 'chauthority' });
});

afterAll(async () => {
  await flow.stop();
});

beforeEach(() => {
  flow.reset();
});

const toolResultIn = (request: ModelRequest): string | null => {
  const last = request.messages.at(-1);
  return last?.role === 'tool' ? JSON.stringify(last.content) : null;
};

const calls = (args: { name: string; input: Record<string, unknown> }) => {
  return stubCompletion({
    toolCalls: [
      {
        id: `call_${args.name}`,
        name: args.name,
        arguments: JSON.stringify(args.input),
      },
    ],
  });
};

const messagesOf = async (sessionId: string): Promise<string> => {
  const read = await flow.project.admin.get(
    `/api/v1/sessions/${sessionId}/messages`
  );
  expect(read.status).toBe(200);
  return JSON.stringify(read.body);
};

describe('an agent that runs as its caller', () => {
  test.each(['add-session-message', 'generate-session-response'])(
    'is refused %s in its contact’s session and in another’s',
    async (action) => {
      const toolId = await flow.project.post('/api/v1/tools', {
        project_id: flow.project.projectId,
        name: `sessions-${(sequence += 1)}`,
        type: 'builtin',
        description: 'Writes in a session',
        actions: [action],
      });
      const { channelId, write } = await flow.connect({
        driver,
        agent: { tool_bindings: [{ tool_id: toolId }], max_steps: 2 },
      });
      await write({ person: 1, text: 'hi' });
      await settledOutcomes({ channelId, events: 1 });
      const theirs = (await sessionOf({ channelId })).publicId;
      await write({ person: 2, text: 'hello' });
      await settledOutcomes({ channelId, events: 2 });
      const own = await db.Session.findOne({
        where: { publicId: { [Op.ne]: theirs } },
        order: [['id', 'DESC']],
        rejectOnEmpty: true,
      });
      const before = await messagesOf(theirs);
      const turns = await db.Generation.count();
      flow.answerWith(({ request, text }) => {
        const result = toolResultIn(request);
        if (result) return stubCompletion({ content: `tool: ${result}` });
        const { tools } = request as unknown as {
          tools: Array<{ function: { name: string } }>;
        };
        return calls({
          name: tools[0].function.name,
          input: { session_id: text, message: 'planted' },
        });
      });
      flow.kinds.requests.length = 0;

      await write({ person: 2, text: theirs });
      await settledOutcomes({ channelId, events: 3 });
      await write({ person: 2, text: own.publicId });
      await settledOutcomes({ channelId, events: 4 });

      for (const { text } of flow.posts(driver)) {
        expect(text).toContain('FORBIDDEN');
      }
      expect(flow.posts(driver)).toHaveLength(2);
      expect(await messagesOf(theirs)).toBe(before);
      expect(await db.Generation.count()).toBe(turns + 2);
    }
  );
});

describe('an approval answered with a tool_context', () => {
  const gatedAgent = async () => {
    const { project } = flow;
    const guardrailId = await project.post('/api/v1/guardrails', {
      project_id: project.projectId,
      name: `sign-off-${(sequence += 1)}`,
      document: { class: 'require_decision' },
    });
    const toolId = await project.post('/api/v1/tools', {
      project_id: project.projectId,
      name: `refund_${sequence}`,
      type: 'http',
      description: 'Refunds an order.',
      parameters: { type: 'object', properties: {} },
      execute: { url: 'https://example.com/refunds', method: 'POST' },
      guardrail_ids: [guardrailId],
    });
    const policyId = await project.post('/api/v1/policies', {
      name: `chauthority-${sequence}`,
      document: {
        statement: [{ effect: 'Allow', action: ['tools:CallTool'] }],
      },
    });
    return {
      name: `refund_${sequence}`,
      agent: {
        run_as: 'agent',
        policy_ids: [policyId],
        tool_bindings: [{ tool_id: toolId }],
        max_steps: 3,
      },
    };
  };

  const reject = async (toolContext: Record<string, string>) => {
    const pending = await flow.project.admin
      .get('/api/v1/decisions')
      .query({ project_id: flow.project.projectId, status: 'pending' });
    expect(pending.body.data).toHaveLength(1);
    const answered = await flow.project.admin
      .post(`/api/v1/decisions/${pending.body.data[0].id}/answer`)
      .send(
        approvalAnswer({
          approved: false,
          reason: 'no',
          tool_context: toolContext,
        })
      );
    expect(answered.status).toBe(200);
  };

  const postsReach = (count: number) => {
    return pollUntil({
      read: () => {
        return flow.posts(driver);
      },
      done: (posts) => {
        return posts.length >= count;
      },
    });
  };

  test('reaches the contact, each time, and stores the context only encrypted', async () => {
    const secret = secretSentinel({ label: 'approver' });
    const { agent, name } = await gatedAgent();
    let decisions = 0;
    const stored: unknown[] = [];
    flow.answerWith(async ({ request }) => {
      const told = tellsOutcome(request);
      if (!told && toolResultIn(request)) {
        return stubCompletion({ content: 'Waiting for sign-off.' });
      }
      const input = { approval_reasoning: 'asked' };
      if (!told) return calls({ name, input });
      decisions += 1;
      // While the turn runs: a settled row drops what it was to run.
      stored.push(
        await db.ChannelInbound.findAll(),
        await db.QueueItem.findAll()
      );
      // The first rejection makes the agent ask again.
      return decisions === 1
        ? calls({ name, input })
        : stubCompletion({ content: 'It was declined twice.' });
    });
    const { channelId, write } = await flow.connect({ driver, agent });
    await write({ text: 'Refund it' });
    await settledOutcomes({ channelId, events: 1 });

    await reject({ 'x-approver-token': secret });
    await postsReach(2);
    await reject({ 'x-approver-token': secret });
    const posts = await postsReach(3);

    expect(
      posts.map(({ text }) => {
        return text;
      })
    ).toEqual([
      'Waiting for sign-off.',
      'Waiting for sign-off.',
      'It was declined twice.',
    ]);
    expect(decisions).toBe(2);
    const outcomes = await settledOutcomes({ channelId, events: 3 });
    expect(
      outcomes.map(({ source, status }) => {
        return [source, status];
      })
    ).toEqual([
      ['provider', 'answered'],
      ['continuation', 'answered'],
      ['continuation', 'answered'],
    ]);
    expect(JSON.stringify(stored)).not.toContain(secret);
  });

  test('answers a message being answered as it is given, too', async () => {
    const { agent, name } = await gatedAgent();
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = () => {};
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    flow.answerWith(async ({ request, text }) => {
      if (tellsOutcome(request)) {
        return stubCompletion({ content: 'It was declined.' });
      }
      if (toolResultIn(request)) {
        return stubCompletion({ content: 'Waiting for sign-off.' });
      }
      if (text !== 'And my invoice?') {
        return calls({ name, input: { approval_reasoning: 'asked' } });
      }
      started();
      await held;
      return stubCompletion({ content: 'Your invoice is attached.' });
    });
    const { channelId, write } = await flow.connect({ driver, agent });
    await write({ text: 'Refund it' });
    await settledOutcomes({ channelId, events: 1 });
    await write({ text: 'And my invoice?' });
    await running;

    await reject({ 'x-approver-token': 'token' });
    release();

    const texts = (await postsReach(3)).map(({ text }) => {
      return text;
    });
    expect(texts.sort()).toEqual([
      'It was declined.',
      'Waiting for sign-off.',
      'Your invoice is attached.',
    ]);
  });
});

test('a contact is answered after the turn an API caller runs in the session', async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started = () => {};
  const running = new Promise<void>((resolve) => {
    started = resolve;
  });
  flow.answerWith(async ({ text }) => {
    if (text === 'from the API') {
      started();
      await held;
    }
    return stubCompletion({ content: `You said: ${text}` });
  });
  const { channelId, write } = await flow.connect({ driver });
  await write({ text: 'one' });
  await settledOutcomes({ channelId, events: 1 });
  const { publicId } = await sessionOf({ channelId });
  await flow.project.admin
    .post(`/api/v1/sessions/${publicId}/messages`)
    .send({ message: 'from the API' });
  const generated = flow.project.admin
    .post(`/api/v1/sessions/${publicId}/generate?wait=true`)
    .then((response) => {
      return response.status;
    });
  await running;

  await write({ text: 'two' });
  await pollUntil({
    read: () => {
      return db.ChannelInbound.count({
        where: { status: 'pending', messageKey: { [Op.ne]: null } },
      });
    },
    done: (waiting) => {
      return waiting === 1;
    },
  });
  await holdsThroughout({
    read: () => {
      return flow.modelRequests.length;
    },
    check: (requests) => {
      expect(requests).toBe(2);
    },
  });
  release();

  await settledOutcomes({ channelId, events: 2 });
  expect(await generated).toBe(200);
  expect(
    flow.posts(driver).map(({ text }) => {
      return text;
    })
  ).toEqual(['You said: one', 'You said: two']);
});
