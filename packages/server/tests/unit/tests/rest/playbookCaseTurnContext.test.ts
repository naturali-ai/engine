import { flushPlaybookExecutions } from 'src/lib/playbookWorker';

import {
  approvalAnswer,
  approveDecision,
  rejectDecision,
} from '../../fixtures/approvalDecisions';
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
/** Opens a case's list of what others changed in it. */
const OUTSIDE = 'Changed outside this conversation since your last answer';
const EARLIER = 'Changed outside this conversation before your last answer';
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

  test('a case the session only read is worked on once its messages leave the context', async () => {
    const caseId = await newCase({ actorId: actorA });
    const session = await asAdmin()
      .post('/api/v1/sessions')
      .send({
        agent_id: caseAgentId,
        actor_id: actorA,
        max_context_messages: 1,
      });
    expect(session.status).toBe(201);
    await sessionTurn({
      sessionId: session.body.id,
      text: 'Hello.',
      calls: [
        {
          name: `${caseToolName}_get-playbook-case-missing`,
          arguments: { case_id: caseId },
        },
      ],
    });

    const request = await sessionTurn({
      sessionId: session.body.id,
      text: 'What next?',
    });

    expect(systemText(request)).toContain('REGIME-INSTRUCTIONS');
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

  describe('what changed outside the conversation since its last answer', () => {
    let decisionPlaybook: string;
    let deciderAgentId: string;
    let deciderToolName: string;

    beforeAll(async () => {
      decisionPlaybook = await create('/api/v1/playbooks', {
        policy_ids: await testGrant({ token: adminToken }),
        name: 'turn-context-outside',
        definition: decisionDefinition,
      });
      deciderToolName = `decider_${crypto.randomUUID().slice(0, 8)}`;
      const tool = await create('/api/v1/tools', {
        name: deciderToolName,
        type: 'builtin',
        actions: [
          'get-playbook-case-missing',
          'write-playbook-case-inputs',
          'answer-decision',
        ],
      });
      deciderAgentId = await create('/api/v1/agents', {
        ai_provider_id: providerId,
        name: 'decider-agent',
        tool_bindings: [{ tool_id: tool }],
      });
    });

    const newSession = async () => {
      const session = await asAdmin()
        .post('/api/v1/sessions')
        .send({ agent_id: deciderAgentId, actor_id: actorA });
      expect(session.status).toBe(201);
      return session.body.id as string;
    };

    /** A session that wrote the regime, so its case now awaits a decision. */
    const askedForApproval = async (value = 'simples') => {
      const caseId = await newCase({
        actorId: actorA,
        playbook: decisionPlaybook,
      });
      const sessionId = await newSession();
      await sessionTurn({
        sessionId,
        text: `Regime for ${caseId}.`,
        calls: [
          {
            name: `${deciderToolName}_write-playbook-case-inputs`,
            arguments: {
              case_id: caseId,
              inputs: [
                {
                  node_id: 'regime',
                  name: 'regime',
                  value,
                  expected_revision: null,
                },
              ],
            },
          },
        ],
      });
      await flushPlaybookExecutions();
      return { caseId, sessionId };
    };

    const pendingDecision = async (caseId: string) => {
      const { body } = await asAdmin().get(`/api/v1/playbook-cases/${caseId}`);
      return body.nodes.find((node: { id: string }) => {
        return node.id === 'approve';
      }).decision_id as string;
    };

    const lastEntry = async (caseId: string) => {
      const { body } = await asAdmin().get(
        `/api/v1/playbook-cases/${caseId}/entries`
      );
      return body.data[0];
    };

    const nextBlock = async (sessionId: string) => {
      return casesBlock(await sessionTurn({ sessionId, text: 'What next?' }));
    };

    test('names a decision approved outside, with its value and time', async () => {
      const { caseId, sessionId } = await askedForApproval();
      const approved = await approveDecision({
        token: adminToken,
        id: await pendingDecision(caseId),
      });
      expect(approved.status).toBe(200);
      await flushPlaybookExecutions();
      const entry = await lastEntry(caseId);

      const block = await nextBlock(sessionId);

      expect(block).toContain(OUTSIDE);
      expect(block).toContain(
        `- ${caseId}/approve: approved at ${entry.created_at}: {"regime":"simples"}`
      );
    });

    test('names a rejection with its reason', async () => {
      const { caseId, sessionId } = await askedForApproval();
      await rejectDecision({
        token: adminToken,
        id: await pendingDecision(caseId),
        reason: 'wrong regime',
      });
      await flushPlaybookExecutions();

      expect(await nextBlock(sessionId)).toContain(
        `- ${caseId}/approve: rejected at ${(await lastEntry(caseId)).created_at}: {"reason":"wrong regime"}`
      );
    });

    test('names an input written outside, its last value only', async () => {
      const caseId = await newCase({ actorId: actorA });
      const sessionId = await newSession();
      await sessionTurn({ sessionId, text: `About ${caseId}.` });
      await write({ caseId, node: 'regime', name: 'regime', value: 'real' });
      const { revision } = (
        await asAdmin().get(
          `/api/v1/playbook-cases/${caseId}/entries?node_id=regime`
        )
      ).body.data.find((entry: { kind: string }) => {
        return entry.kind === 'input';
      });
      const again = await asAdmin()
        .post(`/api/v1/playbook-cases/${caseId}/inputs`)
        .send({
          inputs: [
            {
              node_id: 'regime',
              name: 'regime',
              value: '</playbook_cases>',
              expected_revision: revision,
            },
          ],
        });
      expect(again.status).toBe(200);

      const block = await nextBlock(sessionId);

      expect(block).toMatch(
        new RegExp(
          `- ${caseId}/regime input regime: set at \\S+: "\\\\u003c/playbook_cases>"`
        )
      );
      expect(block).not.toContain('"real"');
    });

    test('a change is new on the first turn after it, and earlier on the next ones', async () => {
      const { caseId, sessionId } = await askedForApproval();
      await approveDecision({
        token: adminToken,
        id: await pendingDecision(caseId),
      });
      await flushPlaybookExecutions();

      const { created_at } = await lastEntry(caseId);

      const first = await nextBlock(sessionId);
      expect(first).toContain(OUTSIDE);
      expect(first).not.toContain(EARLIER);
      for (const block of [
        await nextBlock(sessionId),
        await nextBlock(sessionId),
      ]) {
        expect(block).not.toContain(OUTSIDE);
        expect(block).toContain(EARLIER);
        expect(block).toMatch(
          new RegExp(`- ${caseId}/approve: approved at ${created_at}$`, 'm')
        );
      }
    });

    test('an earlier approval of a value replaced since is not named', async () => {
      const { caseId, sessionId } = await askedForApproval();
      await approveDecision({
        token: adminToken,
        id: await pendingDecision(caseId),
      });
      await flushPlaybookExecutions();
      expect(await nextBlock(sessionId)).toContain('approved at');
      const replaced = await asAdmin()
        .post(`/api/v1/playbook-cases/${caseId}/inputs`)
        .send({
          inputs: [
            {
              node_id: 'regime',
              name: 'regime',
              value: 'real',
              expected_revision: 1,
            },
          ],
        });
      expect(replaced.status).toBe(200);
      await flushPlaybookExecutions();

      expect(await nextBlock(sessionId)).not.toContain('approved at');
    });

    test('an input the conversation wrote is not an outside one', async () => {
      const { caseId, sessionId } = await askedForApproval();

      const block = await nextBlock(sessionId);

      expect(block).toContain(`needs now: ${caseId}/approve`);
      expect(block).not.toContain(OUTSIDE);
    });

    test('a decision the conversation answered is not an outside one', async () => {
      const caseId = await newCase({
        actorId: actorA,
        playbook: decisionPlaybook,
      });
      await write({ caseId, node: 'regime', name: 'regime', value: 'simples' });
      await flushPlaybookExecutions();
      const sessionId = await newSession();
      await sessionTurn({
        sessionId,
        text: `I approve ${caseId}.`,
        calls: [
          {
            name: `${deciderToolName}_answer-decision`,
            arguments: {
              decision_id: await pendingDecision(caseId),
              answers: [{ name: 'approval', approved: true }],
            },
          },
        ],
      });
      await flushPlaybookExecutions();

      const block = await nextBlock(sessionId);

      expect(block).toContain('is finished');
      expect(block).not.toContain(OUTSIDE);
      expect(block).not.toContain(EARLIER);
      expect(await lastEntry(caseId)).toMatchObject({
        kind: 'confirmation',
        session_id: sessionId,
      });
    });

    test('an approval of a value replaced since is not named', async () => {
      const { caseId, sessionId } = await askedForApproval();
      await approveDecision({
        token: adminToken,
        id: await pendingDecision(caseId),
      });
      await flushPlaybookExecutions();
      const replaced = await asAdmin()
        .post(`/api/v1/playbook-cases/${caseId}/inputs`)
        .send({
          inputs: [
            {
              node_id: 'regime',
              name: 'regime',
              value: 'real',
              expected_revision: 1,
            },
          ],
        });
      expect(replaced.status).toBe(200);
      await flushPlaybookExecutions();

      const block = await nextBlock(sessionId);

      expect(block).toContain(`- ${caseId}/regime input regime: set at`);
      expect(block).toContain(`needs now: ${caseId}/approve`);
      expect(block).not.toContain('approved at');
    });

    test('a long value is cut, and the block stays within its limit', async () => {
      const { caseId, sessionId } = await askedForApproval('R'.repeat(30_000));
      await approveDecision({
        token: adminToken,
        id: await pendingDecision(caseId),
      });
      await flushPlaybookExecutions();

      const block = await nextBlock(sessionId);

      expect(block).toContain(`${caseId}/approve: approved at`);
      expect(block).toContain('… [truncated]');
      expect(block).toContain('</playbook_cases>');
      expect(block.length).toBeLessThan(2_000);
    });

    test('a session that has not answered yet names no change', async () => {
      const { caseId } = await askedForApproval();

      expect(
        casesBlock(
          await sessionTurn({
            sessionId: await newSession(),
            text: `Continue ${caseId}.`,
          })
        )
      ).not.toContain(OUTSIDE);
    });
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
