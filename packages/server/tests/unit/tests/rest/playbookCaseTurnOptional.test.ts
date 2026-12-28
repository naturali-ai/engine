import { setupProjectWithUsers, testGrant } from '../../fixtures/bootstrap';
import {
  type ChatRequest,
  createTurnScript,
  requestsOfTurn,
  startChatCompletionStub,
} from '../../fixtures/chatCompletionStub';
import { createPlaybookCase } from '../../fixtures/playbookCase';
import { authenticatedTestClient } from '../../testClient';

/**
 * An unset optional input holds nothing back: a turn's case context goes on to
 * the next required node, and never says the case needs the optional one.
 */
const script = createTurnScript();
const stubPromise = startChatCompletionStub({ reply: script.reply });

const manual = (args: { name: string; required: boolean }) => {
  return { ...args, schema: { type: 'string' }, source: 'manual' };
};

const reads = (args: { node: string; required: boolean }) => {
  return {
    name: args.node,
    schema: { type: 'string' },
    required: args.required,
    source: { node_id: args.node, field: `input.${args.node}` },
  };
};

/** `note`, optional, then `regime`, then `margin`: one wave each. */
const definition = {
  instructions: 'PLAYBOOK-INSTRUCTIONS',
  nodes: [
    {
      id: 'note',
      title: 'Note',
      kind: 'collect',
      instructions: 'NOTE-INSTRUCTIONS',
      inputs: [manual({ name: 'note', required: false })],
    },
    {
      id: 'regime',
      title: 'Regime',
      kind: 'collect',
      instructions: 'REGIME-INSTRUCTIONS',
      knowledge: { document_paths: ['/regimes/'] },
      inputs: [
        manual({ name: 'regime', required: true }),
        reads({ node: 'note', required: false }),
      ],
    },
    {
      id: 'margin',
      title: 'Margin',
      kind: 'collect',
      final: true,
      instructions: 'MARGIN-INSTRUCTIONS',
      knowledge: { document_paths: ['/margins/'] },
      inputs: [
        manual({ name: 'margin', required: true }),
        reads({ node: 'regime', required: true }),
      ],
    },
  ],
};

describe('A turn on a case whose first missing wave is optional', () => {
  let adminToken: string;
  let projectId: string;
  let actorId: string;
  let agentId: string;
  let playbookId: string;
  let seq = 0;

  const asAdmin = () => {
    return authenticatedTestClient(adminToken);
  };

  const create = async (path: string, body: Record<string, unknown>) => {
    const res = await asAdmin()
      .post(path)
      .send({ project_id: projectId, ...body });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const newCase = async () => {
    seq += 1;
    const res = await createPlaybookCase({
      client: asAdmin(),
      playbookId,
      body: { subject: `client-${seq}`, actor_id: actorId },
    });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const newSession = async () => {
    const res = await asAdmin()
      .post('/api/v1/sessions')
      .send({ agent_id: agentId, actor_id: actorId });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  /** Sends `text` in the session; the first request its turn makes. */
  const turn = async (args: {
    sessionId: string;
    text: string;
  }): Promise<ChatRequest> => {
    const marker = script.arm([]);
    const message = await asAdmin()
      .post(`/api/v1/sessions/${args.sessionId}/messages`)
      .send({ message: `${args.text} ${marker}` });
    expect(message.status).toBe(201);
    const generated = await asAdmin()
      .post(`/api/v1/sessions/${args.sessionId}/generate?wait=true`)
      .send({});
    expect(generated.body.status).toBe('completed');
    const [first] = requestsOfTurn({
      requests: (await stubPromise).requests,
      marker,
    });
    return first;
  };

  const messageWith = (request: ChatRequest, tag: string): string => {
    const found = request.messages.find((message) => {
      return String(message.content).includes(tag);
    });
    return String(found?.content);
  };

  const firstTurn = async (caseId: string) => {
    const request = await turn({
      sessionId: await newSession(),
      text: `Continue case ${caseId}.`,
    });
    return {
      block: messageWith(request, '<playbook_cases>'),
      knowledge: messageWith(request, '<knowledge>'),
    };
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'playbookcaseturnoptional',
      policyActions: [],
    });
    adminToken = setup.adminToken;
    projectId = setup.projectId;
    actorId = await create('/api/v1/actors', { name: 'A' });
    await create('/api/v1/documents', {
      content: 'REGIMES: the simplified regime caps revenue.',
      path: '/regimes/simples.md',
    });
    await create('/api/v1/documents', {
      content: 'MARGINS: margins are quoted before tax.',
      path: '/margins/before-tax.md',
    });
    playbookId = await create('/api/v1/playbooks', {
      policy_ids: await testGrant({ token: adminToken }),
      name: 'turn-optional',
      definition,
    });
    agentId = await create('/api/v1/agents', {
      name: 'case-agent',
      ai_provider_id: await create('/api/v1/ai-providers', {
        name: 'stub',
        provider: 'ollama',
        default_model: 'stub-model',
        base_url: (await stubPromise).baseUrl,
      }),
      tool_bindings: [
        {
          tool_id: await create('/api/v1/tools', {
            name: 'cases',
            type: 'builtin',
            actions: ['get-playbook-case-missing'],
          }),
        },
      ],
    });
  });

  test("brings the next required node's instructions and knowledge, and nothing past it", async () => {
    const { block, knowledge } = await firstTurn(await newCase());

    expect(block).toContain('NOTE-INSTRUCTIONS');
    expect(block).toContain('REGIME-INSTRUCTIONS');
    expect(block).not.toContain('MARGIN-INSTRUCTIONS');
    expect(knowledge).toContain('REGIMES');
    expect(knowledge).not.toContain('MARGINS');
  });

  test('names the optional node apart from what the case needs', async () => {
    const caseId = await newCase();

    const { block } = await firstTurn(caseId);

    expect(block).toContain(
      `needs now: ${caseId}/regime. Optional, may stay unset: ${caseId}/note.`
    );
  });

  test('a finished case never needs its optional input, and comes after one that asks', async () => {
    const open = await newCase();
    const done = await newCase();
    const written = await asAdmin()
      .post(`/api/v1/playbook-cases/${done}/inputs`)
      .send({
        inputs: ['regime', 'margin'].map((name) => {
          return { node_id: name, name, value: 'x', expected_revision: null };
        }),
      });
    expect(written.status).toBe(200);

    const { block } = await firstTurn(`${done} and ${open}`);

    expect(block).toMatch(
      new RegExp(
        `Case ${done} .* is finished: nothing required is missing\\..* Optional, may stay unset: ${done}/note\\.`
      )
    );
    expect(block.indexOf(`Case ${open} `)).toBeLessThan(
      block.indexOf(`Case ${done} `)
    );
  });

  test('its block is the same on the next turn when nothing changed', async () => {
    const sessionId = await newSession();
    const caseId = await newCase();

    const first = await turn({ sessionId, text: `Continue case ${caseId}.` });
    const second = await turn({ sessionId, text: 'What next?' });

    const block = messageWith(first, '<playbook_cases>');
    expect(block).toContain('REGIME-INSTRUCTIONS');
    expect(messageWith(second, '<playbook_cases>')).toBe(block);
  });
});
