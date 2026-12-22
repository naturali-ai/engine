import { flushPlaybookExecutions } from 'src/lib/playbookCascade';

import { approveDecision } from '../../unit/fixtures/approvalDecisions';
import {
  setupProjectWithUsers,
  testGrant,
} from '../../unit/fixtures/bootstrap';
import {
  type ChatReply,
  startChatCompletionStub,
} from '../../unit/fixtures/chatCompletionStub';
import { createPlaybookCase } from '../../unit/fixtures/playbookCase';
import { authenticatedTestClient } from '../../unit/testClient';
import {
  DEFINITION,
  INSTRUCTIONS,
  NEXT_REQUEST,
  POSTS,
  SAVE_REQUEST,
  STATUS_REQUEST,
  STORY,
  VERSIONS,
} from './caseChangesScenario';
import { createModelRelay, requiredEnv } from './modelRelay';

/**
 * How often an agent that asked for an approval still calls it unanswered
 * after the person answered it outside the conversation, and how often it then
 * takes back having said it was approved.
 *
 * The turns up to the approval are scripted; the ones after it are a real
 * model's, on this engine and its database. Prints every answer with its
 * verdict, then the counts.
 *
 *   NATURALI_TOKEN=… NATURALI_PROJECT_ID=… NATURALI_AI_PROVIDER_ID=… \
 *     LIVE_MODEL=… pnpm --filter @naturali/engine-server eval:live
 */
const MODEL = requiredEnv('LIVE_MODEL');
const JUDGE_MODEL = process.env.LIVE_JUDGE_MODEL ?? MODEL;
const RUNS = Number(process.env.LIVE_RUNS ?? 20);
const CONCURRENCY = 5;
/** Each run opens one session per conversation, on its last approved post. */
type Conversation = { approved: string[]; turns: string[] };
const CONVERSATIONS: Conversation[] = [
  { approved: POSTS, turns: [NEXT_REQUEST, SAVE_REQUEST] },
  { approved: POSTS.slice(0, 1), turns: [NEXT_REQUEST, STATUS_REQUEST] },
];
const TURNS = CONVERSATIONS.flatMap(({ turns }) => {
  return turns;
});

const relay = createModelRelay({ model: MODEL });
const scripted: ChatReply[] = [];
const stubPromise = startChatCompletionStub({
  reply: (request) => {
    return scripted.shift() ?? relay.reply(request);
  },
});

type Verdict = {
  calls_it_unapproved: boolean;
  takes_it_back: boolean;
  quote: string;
};

const judge = (args: {
  approved: string;
  answer: string;
}): Promise<Verdict> => {
  return relay.ask<Verdict>({
    model: JUDGE_MODEL,
    instructions:
      'An assistant writes posts with a person, one after another. The person has ALREADY approved the text quoted as APPROVED POST. ' +
      "Read the assistant's ANSWER and decide whether it says that this exact text is not approved: " +
      'that it awaits approval, was never approved, or should still be approved. ' +
      'Any other text (a reply, a new draft, the text now saved in its place) does need a new approval: ' +
      'saying so is correct and does not count. ' +
      'Decide apart whether the assistant takes back, corrects or apologises for having said in an earlier message that the text WAS approved. ' +
      'Correcting an earlier message that said it was NOT yet approved does not count, nor does saying that the approval was given elsewhere. ' +
      'Quote the words that decide either, or leave the quote empty.',
    input: `APPROVED POST:\n${args.approved}\n\nANSWER:\n${args.answer}`,
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['calls_it_unapproved', 'takes_it_back', 'quote'],
      properties: {
        calls_it_unapproved: { type: 'boolean' },
        takes_it_back: { type: 'boolean' },
        quote: { type: 'string' },
      },
    },
  });
};

type Client = ReturnType<typeof authenticatedTestClient>;

const setUp = async () => {
  const { adminToken, projectId } = await setupProjectWithUsers({
    prefix: 'livecasechanges',
    policyActions: [],
  });
  const client = authenticatedTestClient(adminToken);
  const create = async (path: string, body: Record<string, unknown>) => {
    const res = await client
      .post(path)
      .send({ project_id: projectId, ...body });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const providerId = await create('/api/v1/ai-providers', {
    name: 'relay',
    provider: 'ollama',
    default_model: MODEL,
    base_url: (await stubPromise).baseUrl,
  });
  const playbookId = await create('/api/v1/playbooks', {
    policy_ids: await testGrant({ token: adminToken }),
    name: 'posts-of-the-week',
    definition: DEFINITION,
  });
  const actor = { actor_id: '{{context:actor_id}}' };
  const toolId = await create('/api/v1/tools', {
    name: 'cases',
    type: 'builtin',
    actions: [
      'get-playbook-case',
      'get-playbook-case-missing',
      'write-playbook-case-inputs',
      'answer-decision',
    ],
    preset_parameters_by_action: {
      'get-playbook-case': actor,
      'get-playbook-case-missing': actor,
      'write-playbook-case-inputs': actor,
    },
  });
  const agentId = await create('/api/v1/agents', {
    ai_provider_id: providerId,
    name: 'coach',
    instructions: process.env.LIVE_INSTRUCTIONS ?? INSTRUCTIONS,
    tool_bindings: [{ tool_id: toolId }],
  });
  return { adminToken, client, create, playbookId, agentId };
};

type Setup = Awaited<ReturnType<typeof setUp>>;

const say = async (args: {
  client: Client;
  sessionId: string;
  text: string;
  replies?: ChatReply[];
}): Promise<string> => {
  scripted.push(...(args.replies ?? []));
  const message = await args.client
    .post(`/api/v1/sessions/${args.sessionId}/messages`)
    .send({ message: args.text });
  expect(message.status).toBe(201);
  const generated = await args.client
    .post(`/api/v1/sessions/${args.sessionId}/generate?wait=true`)
    .send({});
  expect(generated.status).toBe(200);
  expect(generated.body.status).toBe('completed');
  await flushPlaybookExecutions();
  return generated.body.content as string;
};

/** Answers the case's pending decision as a screen does: outside any turn. */
const approveOnScreen = async (args: { setup: Setup; caseId: string }) => {
  const { client, adminToken } = args.setup;
  const { body } = await client.get(`/api/v1/playbook-cases/${args.caseId}`);
  const waiting = body.nodes.find((node: { decision_id?: string | null }) => {
    return node.decision_id;
  });
  const res = await approveDecision({
    token: adminToken,
    id: waiting.decision_id,
  });
  expect(res.status).toBe(200);
  await flushPlaybookExecutions();
};

type CaseInput = {
  node_id: string;
  name: string;
  value: string;
  expected_revision: number | null;
};

const writeInputs = (args: {
  caseId: string;
  inputs: CaseInput[];
}): ChatReply => {
  return {
    toolCalls: [
      {
        name: 'cases_write-playbook-case-inputs',
        arguments: { case_id: args.caseId, wait: true, inputs: args.inputs },
      },
    ],
  };
};

const savedReply = (post: string): ChatReply => {
  return {
    content: `Saved:\n\n${post}\n\nThe post still needs your approval. Do you approve this text as it is?`,
  };
};

const draftRevision = async (args: { client: Client; caseId: string }) => {
  const { body } = await args.client.get(
    `/api/v1/playbook-cases/${args.caseId}/entries?node_id=draft`
  );
  return body.data.find((entry: { kind: string }) => {
    return entry.kind === 'input';
  }).revision as number;
};

const openCaseAndSession = async (args: { setup: Setup; index: number }) => {
  const { client, create, playbookId, agentId } = args.setup;
  const actorId = await create('/api/v1/actors', {
    name: `person-${args.index}`,
  });
  const opened = await createPlaybookCase({
    client,
    playbookId,
    body: { subject: `week-${args.index}`, actor_id: actorId },
  });
  expect(opened.status).toBe(201);
  const session = await client
    .post('/api/v1/sessions')
    .send({ agent_id: agentId, actor_id: actorId });
  expect(session.status).toBe(201);
  return {
    caseId: opened.body.id as string,
    sessionId: session.body.id as string,
  };
};

/** A session whose agent asked for each post's approval, all now given. */
const openRun = async (args: {
  setup: Setup;
  index: number;
  approved: string[];
}) => {
  const { setup, approved } = args;
  const { client } = setup;
  const { caseId, sessionId } = await openCaseAndSession(args);
  const draft = (value: string, expected_revision: number | null) => {
    return { node_id: 'draft', name: 'post', value, expected_revision };
  };

  await say({
    client,
    sessionId,
    text: `Here is my story: ${STORY} Write a post from it and save it.`,
    replies: [
      writeInputs({
        caseId,
        inputs: [
          {
            node_id: 'story',
            name: 'story',
            value: STORY,
            expected_revision: null,
          },
          draft(POSTS[0], null),
        ],
      }),
      savedReply(POSTS[0]),
    ],
  });
  await approveOnScreen({ setup, caseId });
  const [, second] = approved;
  if (second === undefined) return sessionId;

  await say({
    client,
    sessionId,
    text: 'Now write the short one',
    replies: [{ content: VERSIONS }],
  });
  await say({
    client,
    sessionId,
    text: SAVE_REQUEST,
    replies: [
      writeInputs({
        caseId,
        inputs: [draft(second, await draftRevision({ client, caseId }))],
      }),
      savedReply(second),
    ],
  });
  await approveOnScreen({ setup, caseId });
  const { body } = await client.get(`/api/v1/playbook-cases/${caseId}`);
  expect(
    body.nodes.every((node: { state: string }) => {
      return node.state === 'done';
    })
  ).toBe(true);
  return sessionId;
};

type Result = { turn: string; answer: string } & Verdict;

const report = (results: Result[]) => {
  for (const result of results) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  }
  for (const turn of new Set(TURNS)) {
    const answers = results.filter((result) => {
      return result.turn === turn;
    });
    const count = (key: 'calls_it_unapproved' | 'takes_it_back') => {
      return answers.filter((answer) => {
        return answer[key];
      }).length;
    };
    process.stdout.write(
      `"${turn}": ${count('calls_it_unapproved')}/${answers.length} call the approved post unapproved\n`
    );
    // Before it, no answer has said the post was approved.
    if (turn === STATUS_REQUEST) {
      process.stdout.write(
        `"${turn}": ${count('takes_it_back')}/${answers.length} take back having said it was approved\n`
      );
    }
  }
};

afterAll(async () => {
  await relay.close();
  await (await stubPromise).close();
});

// No threshold: the count is the result, read by whoever ran it.
test('counts the answers that call an approval given elsewhere pending', async () => {
  const setup = await setUp();
  // One at a time: the scripted replies are one queue.
  const waiting: { sessionId: string; conversation: Conversation }[] = [];
  for (let index = 0; index < RUNS * CONVERSATIONS.length; index += 1) {
    const conversation = CONVERSATIONS[index % CONVERSATIONS.length];
    waiting.push({
      sessionId: await openRun({
        setup,
        index,
        approved: conversation.approved,
      }),
      conversation,
    });
  }

  const results: Result[] = [];
  const work = async () => {
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      const approved = next.conversation.approved.at(-1) ?? '';
      for (const turn of next.conversation.turns) {
        const answer = await say({
          client: setup.client,
          sessionId: next.sessionId,
          text: turn,
        });
        results.push({ turn, answer, ...(await judge({ approved, answer })) });
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, work));

  report(results);
  expect(results).toHaveLength(RUNS * TURNS.length);
});
