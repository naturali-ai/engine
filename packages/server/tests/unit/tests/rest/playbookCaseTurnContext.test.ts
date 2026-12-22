import { flushPlaybookExecutions } from 'src/lib/playbookCascade';

import { approvalAnswer } from '../../fixtures/approvalDecisions';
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
 * A turn of an agent bound to a case tool starts knowing what the session's
 * cases need next: the instructions of each case's frontier nodes and their
 * playbook, and one knowledge search over those nodes' knowledge. A case with
 * no frontier states where its nodes stand and its playbook's instructions.
 * Nodes past the frontier and another actor's cases add nothing.
 */
const script = createTurnScript();
const stubPromise = startChatCompletionStub({ reply: script.reply });

const manual = (name: string) => {
  return { name, schema: { type: 'string' }, required: true, source: 'manual' };
};

const definition = (args: { playbookLimit?: number } = {}) => {
  return {
    instructions: 'PLAYBOOK-INSTRUCTIONS: price for the client.',
    knowledge: {
      document_paths: ['/handbook/'],
      ...(args.playbookLimit !== undefined && { limit: args.playbookLimit }),
    },
    nodes: [
      {
        id: 'regime',
        title: 'Regime',
        kind: 'collect',
        instructions: 'REGIME-INSTRUCTIONS: ask for the tax regime.',
        knowledge: { document_paths: ['/regimes/'] },
        inputs: [manual('regime')],
      },
      {
        id: 'margin',
        title: 'Margin',
        kind: 'collect',
        final: true,
        instructions: 'MARGIN-INSTRUCTIONS: ask for the margin.',
        knowledge: { document_paths: ['/margins/'] },
        inputs: [
          {
            name: 'regime',
            schema: { type: 'string' },
            required: true,
            source: { node_id: 'regime', field: 'input.regime' },
          },
          manual('margin'),
        ],
      },
    ],
  };
};

const decisionDefinition = {
  nodes: [
    {
      id: 'regime',
      title: 'Regime',
      kind: 'collect',
      inputs: [manual('regime')],
    },
    {
      id: 'approve',
      title: 'Approve the regime',
      kind: 'decision',
      final: true,
      instructions: 'APPROVE-INSTRUCTIONS: confirm the regime.',
      knowledge: { document_paths: ['/margins/'], min_score: 0.5 },
      inputs: [
        {
          name: 'regime',
          schema: { type: 'string' },
          required: true,
          source: { node_id: 'regime', field: 'output.regime' },
        },
      ],
    },
  ],
};

describe('Playbook case context on an agent turn', () => {
  let adminToken: string;
  let projectId: string;
  let providerId: string;
  let actorA: string;
  let actorB: string;
  let playbookId: string;
  let caseAgentId: string;
  let caseToolName: string;
  let plainAgentId: string;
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

  const newPlaybook = async (args: { playbookLimit?: number } = {}) => {
    seq += 1;
    return create('/api/v1/playbooks', {
      policy_ids: await testGrant({ token: adminToken }),
      name: `turn-context-${seq}`,
      definition: definition(args),
    });
  };

  const newCase = async (args: { actorId: string; playbook?: string }) => {
    seq += 1;
    const res = await createPlaybookCase({
      client: asAdmin(),
      playbookId: args.playbook ?? playbookId,
      body: { subject: `client-${seq}`, actor_id: args.actorId },
    });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const write = async (args: {
    caseId: string;
    node: string;
    name: string;
    value: string;
  }) => {
    const res = await asAdmin()
      .post(`/api/v1/playbook-cases/${args.caseId}/inputs`)
      .send({
        inputs: [
          {
            node_id: args.node,
            name: args.name,
            value: args.value,
            expected_revision: null,
          },
        ],
      });
    expect(res.status).toBe(200);
  };

  /**
   * One session turn whose message names `caseId`: its first request and its
   * generation.
   */
  const turnWithGeneration = async (args: {
    agentId?: string;
    actorId: string;
    caseId: string;
  }): Promise<{ request: ChatRequest; generationId: string }> => {
    const session = await asAdmin()
      .post('/api/v1/sessions')
      .send({ agent_id: args.agentId ?? caseAgentId, actor_id: args.actorId });
    expect(session.status).toBe(201);
    const marker = script.arm([]);
    const message = await asAdmin()
      .post(`/api/v1/sessions/${session.body.id}/messages`)
      .send({ message: `Continue case ${args.caseId}. ${marker}` });
    expect(message.status).toBe(201);
    const generated = await asAdmin()
      .post(`/api/v1/sessions/${session.body.id}/generate?wait=true`)
      .send({});
    expect(generated.status).toBe(200);
    expect(generated.body.status).toBe('completed');
    const [first] = requestsOfTurn({
      requests: (await stubPromise).requests,
      marker,
    });
    return { request: first, generationId: generated.body.generation_id };
  };

  const turn = async (
    args: Parameters<typeof turnWithGeneration>[0]
  ): Promise<ChatRequest> => {
    return (await turnWithGeneration(args)).request;
  };

  const systemText = (request: ChatRequest): string => {
    return request.messages
      .filter((message) => {
        return message.role === 'system';
      })
      .map((message) => {
        return JSON.stringify(message.content);
      })
      .join('\n');
  };

  /** The system message holding the turn's cases; empty when there is none. */
  const casesBlock = (request: ChatRequest): string => {
    const found = request.messages.find((message) => {
      return (
        message.role === 'system' &&
        String(message.content).includes('<playbook_cases>')
      );
    });
    return found ? String(found.content) : '';
  };

  const finish = async (caseId: string) => {
    await write({ caseId, node: 'regime', name: 'regime', value: 'simples' });
    await write({ caseId, node: 'margin', name: 'margin', value: '20%' });
  };

  const knowledgeText = (request: ChatRequest): string => {
    return request.messages
      .map((message) => {
        return JSON.stringify(message.content);
      })
      .filter((content) => {
        return content.includes('<knowledge>');
      })
      .join('\n');
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'playbookcaseturncontext',
      policyActions: [],
    });
    adminToken = setup.adminToken;
    projectId = setup.projectId;
    providerId = await create('/api/v1/ai-providers', {
      name: 'stub',
      provider: 'ollama',
      default_model: 'stub-model',
      base_url: (await stubPromise).baseUrl,
    });
    actorA = await create('/api/v1/actors', { name: 'A' });
    actorB = await create('/api/v1/actors', { name: 'B' });
    await create('/api/v1/documents', {
      content: 'HANDBOOK: prices are set per regime.',
      path: '/handbook/pricing.md',
    });
    await create('/api/v1/documents', {
      content: 'REGIMES: the simplified regime caps revenue.',
      path: '/regimes/simples.md',
    });
    await create('/api/v1/documents', {
      content: 'MARGINS: margins are quoted before tax.',
      path: '/margins/before-tax.md',
    });
    playbookId = await newPlaybook();
    caseToolName = `cases_${crypto.randomUUID().slice(0, 8)}`;
    const caseTool = await create('/api/v1/tools', {
      name: caseToolName,
      type: 'builtin',
      actions: ['get-playbook-case-missing', 'write-playbook-case-inputs'],
    });
    caseAgentId = await create('/api/v1/agents', {
      ai_provider_id: providerId,
      name: 'case-agent',
      tool_bindings: [{ tool_id: caseTool }],
    });
    plainAgentId = await create('/api/v1/agents', {
      ai_provider_id: providerId,
      name: 'plain-agent',
    });
  });

  test("injects only the frontier node's instructions and knowledge", async () => {
    const caseId = await newCase({ actorId: actorA });

    const request = await turn({ actorId: actorA, caseId });

    const system = systemText(request);
    expect(system).toContain(caseId);
    expect(system).toContain('PLAYBOOK-INSTRUCTIONS');
    expect(system).toContain('REGIME-INSTRUCTIONS');
    expect(system).not.toContain('MARGIN-INSTRUCTIONS');
    const knowledge = knowledgeText(request);
    expect(knowledge).toContain('HANDBOOK');
    expect(knowledge).toContain('REGIMES');
    expect(knowledge).not.toContain('MARGINS');
  });

  test("the turn's transcript shows the frontier knowledge the model received", async () => {
    const caseId = await newCase({ actorId: actorA });

    const { request, generationId } = await turnWithGeneration({
      actorId: actorA,
      caseId,
    });

    const res = await asAdmin().get(
      `/api/v1/generations/${generationId}/transcript`
    );
    expect(res.status).toBe(200);
    expect(knowledgeText(request)).toContain('REGIMES');
    expect(res.body.input).toEqual(
      request.messages.map(({ role, content }) => {
        return { role, content };
      })
    );
  });

  test('moves to the next node once the frontier is filled', async () => {
    const caseId = await newCase({ actorId: actorA });
    await write({ caseId, node: 'regime', name: 'regime', value: 'simples' });

    const request = await turn({ actorId: actorA, caseId });

    const system = systemText(request);
    expect(system).toContain('MARGIN-INSTRUCTIONS');
    expect(system).not.toContain('REGIME-INSTRUCTIONS');
    const knowledge = knowledgeText(request);
    expect(knowledge).toContain('MARGINS');
    expect(knowledge).not.toContain('REGIMES');
  });

  test('a done case states nothing is missing and its done nodes', async () => {
    const caseId = await newCase({ actorId: actorA });
    await finish(caseId);

    const request = await turn({ actorId: actorA, caseId });

    const block = casesBlock(request);
    expect(block).toContain(`Case ${caseId} `);
    expect(block).toContain('is finished: nothing is missing.');
    expect(block).toContain(`Done: ${caseId}/regime, ${caseId}/margin.`);
    expect(block).not.toContain('Not done:');
    expect(block).toContain(`[${caseId} playbook]`);
    expect(block).toContain('PLAYBOOK-INSTRUCTIONS');
    expect(block).not.toContain('REGIME-INSTRUCTIONS');
    expect(block).not.toContain('MARGIN-INSTRUCTIONS');
    expect(knowledgeText(request)).toBe('');
  });

  test("every case line carries its playbook's id beside the name", async () => {
    const asking = await newCase({ actorId: actorA });
    const done = await newCase({
      actorId: actorA,
      playbook: await newPlaybook(),
    });
    await finish(done);

    const block = casesBlock(
      await turn({ actorId: actorA, caseId: `${done} and ${asking}` })
    );

    for (const caseId of [asking, done]) {
      const { body } = await asAdmin().get(`/api/v1/playbook-cases/${caseId}`);
      const playbook = await asAdmin().get(
        `/api/v1/playbooks/${body.playbook_id}`
      );
      expect(block).toContain(
        `Case ${caseId} (playbook ${playbook.body.name}, playbook_id ${body.playbook_id}, subject ${body.subject}) `
      );
    }
  });

  test('a case with inputs missing comes before a finished one changed later', async () => {
    const open = await newCase({ actorId: actorA });
    const done = await newCase({ actorId: actorA });
    await finish(done);

    const block = casesBlock(
      await turn({ actorId: actorA, caseId: `${done} and ${open}` })
    );

    expect(block).toContain(`needs now: ${open}/regime`);
    expect(block.indexOf(`Case ${open} `)).toBeLessThan(
      block.indexOf(`Case ${done} `)
    );
  });

  test('at most 10 cases are in the block, finished ones counted', async () => {
    const cases: string[] = [];
    for (let index = 0; index < 11; index += 1) {
      const caseId = await newCase({ actorId: actorA });
      await finish(caseId);
      cases.push(caseId);
    }

    const block = casesBlock(
      await turn({ actorId: actorA, caseId: cases.join(' ') })
    );

    const shown = cases.filter((caseId) => {
      return block.includes(`Case ${caseId} `);
    });
    expect(shown).toEqual(cases.slice(1));
  });

  test('the block is cut at its limit from the finished cases', async () => {
    const long = await create('/api/v1/playbooks', {
      policy_ids: await testGrant({ token: adminToken }),
      name: 'turn-context-long',
      definition: { ...definition(), instructions: 'L'.repeat(20_000) },
    });
    const open = await newCase({ actorId: actorA });
    const done = await newCase({ actorId: actorA, playbook: long });
    await finish(done);

    const request = await turn({
      actorId: actorA,
      caseId: `${done} and ${open}`,
    });

    const text = casesBlock(request);
    expect(text).toContain('REGIME-INSTRUCTIONS');
    expect(text).toContain(`Case ${done} `);
    expect(text).toHaveLength(20_000 + '\n[truncated]'.length);
    expect(text.endsWith('\n[truncated]')).toBe(true);
  });

  test("another actor's case adds nothing", async () => {
    const caseId = await newCase({ actorId: actorB });

    const request = await turn({ actorId: actorA, caseId });

    expect(systemText(request)).not.toContain('PLAYBOOK-INSTRUCTIONS');
    expect(knowledgeText(request)).toBe('');
  });

  test('an agent with no case tool gets nothing', async () => {
    const caseId = await newCase({ actorId: actorA });

    const request = await turn({
      agentId: plainAgentId,
      actorId: actorA,
      caseId,
    });

    expect(systemText(request)).not.toContain('PLAYBOOK-INSTRUCTIONS');
    expect(knowledgeText(request)).toBe('');
  });

  test("the knowledge's limit bounds the results injected", async () => {
    const caseId = await newCase({
      actorId: actorA,
      playbook: await newPlaybook({ playbookLimit: 1 }),
    });

    const request = await turn({ actorId: actorA, caseId });

    const knowledge = knowledgeText(request);
    const found = ['HANDBOOK', 'REGIMES'].filter((marker) => {
      return knowledge.includes(marker);
    });
    expect(found).toHaveLength(1);
  });
  /** Sends `text` in `sessionId` and runs the turn; its first request. */
  const sessionTurn = async (args: {
    sessionId: string;
    text: string;
    calls?: Array<{ name: string; arguments: Record<string, unknown> }>;
  }): Promise<ChatRequest> => {
    const marker = script.arm(args.calls ?? []);
    const message = await asAdmin()
      .post(`/api/v1/sessions/${args.sessionId}/messages`)
      .send({ message: `${args.text} ${marker}` });
    expect(message.status).toBe(201);
    const generated = await asAdmin()
      .post(`/api/v1/sessions/${args.sessionId}/generate?wait=true`)
      .send({});
    expect(generated.status).toBe(200);
    expect(generated.body.status).toBe('completed');
    const [first] = requestsOfTurn({
      requests: (await stubPromise).requests,
      marker,
    });
    return first;
  };

  test('a case the session wrote is followed to its next node', async () => {
    const caseId = await newCase({ actorId: actorA });
    const session = await asAdmin()
      .post('/api/v1/sessions')
      .send({ agent_id: caseAgentId, actor_id: actorA });
    expect(session.status).toBe(201);
    await sessionTurn({
      sessionId: session.body.id,
      text: `Regime is simples for ${caseId}.`,
      calls: [
        {
          name: `${caseToolName}_write-playbook-case-inputs`,
          arguments: {
            case_id: caseId,
            inputs: [
              {
                node_id: 'regime',
                name: 'regime',
                value: 'simples',
                expected_revision: null,
              },
            ],
          },
        },
      ],
    });

    const request = await sessionTurn({
      sessionId: session.body.id,
      text: 'What next?',
    });

    expect(systemText(request)).toContain('MARGIN-INSTRUCTIONS');
    expect(systemText(request)).not.toContain('REGIME-INSTRUCTIONS');
  });

  test('a decision node awaiting its answer is on the frontier', async () => {
    seq += 1;
    const decisionPlaybook = await create('/api/v1/playbooks', {
      policy_ids: await testGrant({ token: adminToken }),
      name: `turn-context-decision-${seq}`,
      definition: decisionDefinition,
    });
    const caseId = await newCase({
      actorId: actorA,
      playbook: decisionPlaybook,
    });
    await write({ caseId, node: 'regime', name: 'regime', value: 'simples' });
    await flushPlaybookExecutions();

    const request = await turn({ actorId: actorA, caseId });

    expect(systemText(request)).toContain(`${caseId}/approve`);
    expect(systemText(request)).toContain('APPROVE-INSTRUCTIONS');
  });

  describe('a case that asks for nothing and is not finished', () => {
    const regimeInput = {
      name: 'regime',
      schema: { type: 'string' },
      required: true,
      source: { node_id: 'regime', field: 'output.regime' },
    };

    const [regimeNode, approveNode] = decisionDefinition.nodes;

    const newPlaybookWith = async (body: Record<string, unknown>) => {
      seq += 1;
      return create('/api/v1/playbooks', {
        policy_ids: await testGrant({ token: adminToken }),
        name: `turn-context-unfinished-${seq}`,
        definition: { instructions: 'PLAYBOOK-INSTRUCTIONS', ...body },
      });
    };

    /** A case whose final node runs a tool nothing listens behind. */
    const newQuoteCase = async () => {
      const tool = await create('/api/v1/tools', {
        name: `quote-${crypto.randomUUID().slice(0, 8)}`,
        type: 'http',
        description: 'Quotes',
        parameters: { type: 'object', properties: {} },
        execute: { url: 'http://127.0.0.1:9/quote', method: 'POST' },
      });
      return newCase({
        actorId: actorA,
        playbook: await newPlaybookWith({
          nodes: [
            regimeNode,
            {
              id: 'quote',
              title: 'Quote',
              kind: 'execute',
              final: true,
              inputs: [regimeInput],
              executor: {
                type: 'tool',
                id: tool,
                input: { value: { var: 'regime' } },
              },
            },
          ],
        }),
      });
    };

    const fillRegime = async (caseId: string) => {
      await write({ caseId, node: 'regime', name: 'regime', value: 'simples' });
      await flushPlaybookExecutions();
    };

    const answerApproval = async (args: {
      caseId: string;
      approved: boolean;
    }) => {
      const read = await asAdmin().get(`/api/v1/playbook-cases/${args.caseId}`);
      const { decision_id: id } = read.body.nodes.find(
        (node: { id: string }) => {
          return node.id === 'approve';
        }
      );
      const res = await asAdmin()
        .post(`/api/v1/decisions/${id}/answer`)
        .send(approvalAnswer({ approved: args.approved, reason: 'No.' }));
      expect(res.status).toBe(200);
      await flushPlaybookExecutions();
    };

    test.each([
      {
        approved: true,
        states: 'is finished: nothing is missing.',
        nodes: (caseId: string) => {
          return `Done: ${caseId}/regime, ${caseId}/approve.`;
        },
      },
      {
        approved: false,
        states: 'but is not finished.',
        nodes: (caseId: string) => {
          return `Not done: ${caseId}/approve (rejected). Done: ${caseId}/regime.`;
        },
      },
    ])(
      "a decision answered outside the conversation ($approved) is in the session's next turn",
      async ({ approved, states, nodes }) => {
        const caseId = await newCase({
          actorId: actorA,
          playbook: await newPlaybookWith(decisionDefinition),
        });
        const session = await asAdmin()
          .post('/api/v1/sessions')
          .send({ agent_id: caseAgentId, actor_id: actorA });
        const sessionId = session.body.id as string;
        await sessionTurn({
          sessionId,
          text: 'Regime is simples.',
          calls: [
            {
              name: `${caseToolName}_write-playbook-case-inputs`,
              arguments: {
                case_id: caseId,
                inputs: [
                  {
                    node_id: 'regime',
                    name: 'regime',
                    value: 'simples',
                    expected_revision: null,
                  },
                ],
              },
            },
          ],
        });
        await flushPlaybookExecutions();
        const before = await sessionTurn({ sessionId, text: 'And now?' });
        expect(casesBlock(before)).toContain(`needs now: ${caseId}/approve`);
        await answerApproval({ caseId, approved });

        const block = casesBlock(
          await sessionTurn({ sessionId, text: 'What next?' })
        );

        expect(block).toContain(states);
        expect(block).toContain(nodes(caseId));
        expect(block).toContain('PLAYBOOK-INSTRUCTIONS');
      }
    );

    test('a failed node is named, never reported as finished', async () => {
      const caseId = await newQuoteCase();
      await fillRegime(caseId);

      const block = casesBlock(await turn({ actorId: actorA, caseId }));

      expect(block).toContain(
        `has no final node waiting on an input or an answer, but is not finished. Not done: ${caseId}/quote (failed). Done: ${caseId}/regime.`
      );
      expect(block).not.toContain('nothing is missing');
    });

    test('a paused case says so beside the node it holds', async () => {
      const caseId = await newQuoteCase();
      const paused = await asAdmin().post(
        `/api/v1/playbook-cases/${caseId}/pause`
      );
      expect(paused.status).toBe(200);
      await fillRegime(caseId);

      const block = casesBlock(await turn({ actorId: actorA, caseId }));

      expect(block).toContain(`Not done: ${caseId}/regime (ready)`);
      expect(block).toContain('The case is paused: no node runs.');
      expect(block).not.toContain('nothing is missing');
    });

    test('a node held by an upstream case names what blocks it', async () => {
      const upstreamPlaybook = await newPlaybookWith({
        nodes: [regimeNode, approveNode],
      });
      const upstreamCase = await newCase({
        actorId: actorA,
        playbook: upstreamPlaybook,
      });
      await fillRegime(upstreamCase);
      const res = await createPlaybookCase({
        client: asAdmin(),
        playbookId: await newPlaybookWith({
          upstreams: [{ name: 'client', playbook_id: upstreamPlaybook }],
          nodes: [
            {
              id: 'client_regime',
              title: 'Client regime',
              kind: 'upstream',
              final: true,
              upstream: { name: 'client', node_id: 'approve' },
              inputs: [],
            },
          ],
        }),
        body: {
          subject: 'held',
          actor_id: actorA,
          upstreams: { client: upstreamCase },
        },
      });
      expect(res.status).toBe(201);
      const caseId = res.body.id as string;

      const block = casesBlock(await turn({ actorId: actorA, caseId }));

      expect(block).toContain(
        `Not done: ${caseId}/client_regime (blocked: waits on client.approve).`
      );
      expect(block).not.toContain('nothing is missing');
    });

    test('a playbook with no final node is finished once every node is done', async () => {
      const caseId = await newCase({
        actorId: actorA,
        playbook: await newPlaybookWith({ nodes: [regimeNode] }),
      });

      const empty = casesBlock(await turn({ actorId: actorA, caseId }));
      await fillRegime(caseId);
      const filled = casesBlock(await turn({ actorId: actorA, caseId }));

      expect(empty).toContain(
        `but is not finished. Not done: ${caseId}/regime (blocked: missing regime).`
      );
      expect(filled).toContain('is finished: nothing is missing.');
    });
  });
});
