import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { approvalAnswer } from '../../fixtures/approvalDecisions';
import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient } from '../../testClient';

// The decisions a guardrail-held call needs, one per distinct decider_id and
// one shared by the guardrails naming none: a machine's first, a person's
// last, one pending at a time, a refusal stopping the rest. Driven through an
// orchestration tool node, whose gate waits on a machine's answer.

type Answer = { approved: boolean; reason?: string; arguments?: object };

describe('guardrail decision chain', () => {
  let server: Server;
  let baseUrl: string;
  const calls: Record<string, Array<Record<string, unknown>>> = {};
  const answers: Record<string, Answer> = {};

  let userToken: string;
  let projectId: string;
  let policyId: string;
  let seq = 0;

  const unique = (base: string): string => {
    seq += 1;
    return `${base}-${seq}`;
  };

  const startServer = async (): Promise<string> => {
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
      });
      req.on('end', () => {
        const path = req.url ?? '';
        (calls[path] ??= []).push(raw ? JSON.parse(raw) : {});
        res.writeHead(200, { 'Content-Type': 'application/json' });
        const answer = answers[path];
        res.end(
          JSON.stringify(
            answer
              ? { answers: [{ type: 'approval', name: 'approval', ...answer }] }
              : { ok: true }
          )
        );
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address() as AddressInfo;
    return `http://127.0.0.1:${port}`;
  };

  const callsTo = (path: string) => {
    return calls[path] ?? [];
  };

  const post = async (path: string, body: Record<string, unknown>) => {
    const res = await authenticatedTestClient(userToken)
      .post(`/api/v1/${path}`)
      .send({ project_id: projectId, ...body });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const httpTool = (path: string) => {
    return post('tools', {
      name: unique('tool'),
      type: 'http',
      execute: { url: `${baseUrl}${path}`, method: 'POST' },
    });
  };

  /** A decider answered by a tool at `path`, or by a person. */
  const approvalDecider = async (args: {
    path?: string;
    answer?: Answer;
    escalation?: object;
  }): Promise<string> => {
    let answerer: Record<string, unknown> = { type: 'person' };
    if (args.path) {
      answers[args.path] = args.answer ?? { approved: true };
      answerer = { type: 'tool', id: await httpTool(args.path) };
    }
    return post('deciders', {
      policy_ids: [policyId],
      name: unique('approver'),
      answerer,
      questions: [
        { type: 'approval', name: 'approval', instructions: 'Run it?' },
      ],
      ...(args.escalation ? { escalation: args.escalation } : {}),
    });
  };

  const guardrail = (args: { deciderId?: string; expiresIn?: number } = {}) => {
    return post('guardrails', {
      name: unique('hold'),
      document: {
        class: 'require_decision',
        ...(args.expiresIn ? { expires_in: args.expiresIn } : {}),
      },
      ...(args.deciderId ? { decider_id: args.deciderId } : {}),
    });
  };

  /** Runs a tool node calling `path`, held by `guardrailIds` in that order. */
  const runGated = async (args: {
    path: string;
    guardrailIds: string[];
    rejectedEdge?: boolean;
  }) => {
    const toolId = await post('tools', {
      name: unique('gated'),
      type: 'http',
      execute: { url: `${baseUrl}${args.path}`, method: 'POST' },
      guardrail_ids: args.guardrailIds,
    });
    const orchestrationId = await post('orchestrations', {
      name: unique('gated-run'),
      nodes: [
        {
          id: 'act',
          type: 'tool',
          tool_id: toolId,
          input_mapping: { amount: 100 },
        },
        {
          id: 'refused',
          type: 'transform',
          expression: 'refused',
          state_mapping: { 'state.branch': { var: 'output.result' } },
        },
      ],
      edges:
        args.rejectedEdge === false
          ? [{ from: 'act', to: 'refused' }]
          : [{ from: 'act', to: 'refused', condition: 'rejected' }],
    });
    const run = await authenticatedTestClient(userToken)
      .post('/api/v1/orchestration-runs')
      .send({ wait: true, orchestration_id: orchestrationId, input: {} });
    expect(run.status).toBe(201);
    return run.body as {
      id: string;
      status: string;
      required_action?: { decision_id?: string };
    };
  };

  const getRun = async (id: string) => {
    const res = await authenticatedTestClient(userToken).get(
      `/api/v1/orchestration-runs/${id}`
    );
    expect(res.status).toBe(200);
    return res.body;
  };

  const getDecision = async (id: string) => {
    const res = await authenticatedTestClient(userToken).get(
      `/api/v1/decisions/${id}`
    );
    expect(res.status).toBe(200);
    return res.body;
  };

  const answer = (id: string, approved: boolean) => {
    return authenticatedTestClient(userToken)
      .post(`/api/v1/decisions/${id}/answer`)
      .send(
        approvalAnswer(approved ? { approved } : { approved, reason: 'No.' })
      );
  };

  beforeAll(async () => {
    baseUrl = await startServer();
    const setup = await setupProjectWithUsers({
      prefix: 'guardchain',
      policyActions: [
        'tools:CallTool',
        'tools:CreateTool',
        'tools:GetTool',
        'guardrails:CreateGuardrail',
        'guardrails:GetGuardrail',
        'deciders:CreateDecider',
        'deciders:CreateDecision',
        'deciders:GetDecision',
        'deciders:ListDecisions',
        'deciders:AnswerDecision',
        'orchestrations:CreateOrchestration',
        'orchestrations:GetOrchestration',
        'orchestrations:StartRun',
        'orchestrations:GetRun',
      ],
    });
    userToken = setup.userToken;
    projectId = setup.projectId;
    policyId = setup.policyId!;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  });

  test('a machine approving runs the call without a pending decision', async () => {
    const deciderId = await approvalDecider({ path: '/approve-1' });
    const run = await runGated({
      path: '/act-1',
      guardrailIds: [await guardrail({ deciderId })],
    });

    expect(run.status).toBe('completed');
    expect(callsTo('/act-1')).toHaveLength(1);
    const [asked] = callsTo('/approve-1');
    expect(JSON.stringify(asked)).toContain('"amount":100');
  });

  test('the machine decision carries the proposed action and its source', async () => {
    const deciderId = await approvalDecider({ path: '/approve-2' });
    const run = await runGated({
      path: '/act-2',
      guardrailIds: [await guardrail({ deciderId })],
    });

    const list = await authenticatedTestClient(userToken).get(
      `/api/v1/decisions?project_id=${projectId}&decider_id=${deciderId}`
    );
    expect(list.status).toBe(200);
    const [decision] = list.body.data;
    expect(decision.status).toBe('completed');
    expect(decision.source).toMatchObject({
      type: 'orchestration_run',
      id: run.id,
    });
    expect(decision.proposed_action.arguments).toEqual({ amount: 100 });
    expect(decision.answers[0]).toMatchObject({ approved: true });
  });

  test('a machine refusing routes the call rejected and never runs it', async () => {
    const deciderId = await approvalDecider({
      path: '/refuse-3',
      answer: { approved: false, reason: 'too much' },
    });
    const run = await runGated({
      path: '/act-3',
      guardrailIds: [await guardrail({ deciderId })],
    });

    expect(run.status).toBe('completed');
    expect(callsTo('/act-3')).toHaveLength(0);
  });

  test('a machine refusing with no rejected edge fails the run as a person refusing does', async () => {
    const deciderId = await approvalDecider({
      path: '/refuse-3b',
      answer: { approved: false, reason: 'too much' },
    });
    const run = await runGated({
      path: '/act-3b',
      guardrailIds: [await guardrail({ deciderId })],
      rejectedEdge: false,
    });

    expect(run.status).toBe('failed');
    const failed = await getRun(run.id);
    expect(failed.error).toMatchObject({
      code: 'ORCHESTRATION_DECISION_REJECTED',
      meta: { node_id: 'act' },
    });
    expect(failed.error.meta.decision_id).toMatch(/^dec_/);
    expect(callsTo('/act-3b')).toHaveLength(0);
  });

  test('a machine is asked before a person, whatever the attachment order', async () => {
    const machineId = await approvalDecider({ path: '/approve-4' });
    const run = await runGated({
      path: '/act-4',
      guardrailIds: [
        await guardrail(),
        await guardrail({ deciderId: machineId }),
      ],
    });

    expect(callsTo('/approve-4')).toHaveLength(1);
    expect(run.status).toBe('awaiting_input');
    const pendingId = run.required_action?.decision_id as string;
    const pending = await getDecision(pendingId);
    expect(pending).toMatchObject({ status: 'pending', decider_id: null });

    expect((await answer(pendingId, true)).status).toBe(200);
    expect((await getRun(run.id)).status).toBe('completed');
    expect(callsTo('/act-4')).toHaveLength(1);
  });

  test('a refusal stops the rest of the chain', async () => {
    const refusing = await approvalDecider({
      path: '/refuse-5',
      answer: { approved: false },
    });
    const later = await approvalDecider({ path: '/approve-5' });
    const run = await runGated({
      path: '/act-5',
      guardrailIds: [
        await guardrail({ deciderId: refusing }),
        await guardrail({ deciderId: later }),
        await guardrail(),
      ],
    });

    expect(run.status).toBe('completed');
    expect(callsTo('/approve-5')).toHaveLength(0);
    expect(callsTo('/act-5')).toHaveLength(0);
  });

  test('guardrails sharing a decider ask it once, under the shortest window', async () => {
    const personId = await approvalDecider({});
    const run = await runGated({
      path: '/act-6',
      guardrailIds: [
        await guardrail({ deciderId: personId, expiresIn: 7200 }),
        await guardrail({ deciderId: personId, expiresIn: 600 }),
      ],
    });

    const pending = await getDecision(
      run.required_action?.decision_id as string
    );
    expect(pending.decider_id).toBe(personId);
    const window =
      new Date(pending.expires_at).getTime() -
      new Date(pending.created_at).getTime();
    expect(window).toBeGreaterThan(590_000);
    expect(window).toBeLessThanOrEqual(600_000);

    expect((await answer(pending.id, true)).status).toBe(200);
    expect((await getRun(run.id)).status).toBe('completed');
    expect(callsTo('/act-6')).toHaveLength(1);
  });

  test('two people answer one at a time, the run waiting on the current one', async () => {
    const personId = await approvalDecider({});
    const run = await runGated({
      path: '/act-7',
      guardrailIds: [
        await guardrail(),
        await guardrail({ deciderId: personId }),
      ],
    });
    const first = await getDecision(run.required_action?.decision_id as string);
    expect(first.decider_id).toBe(personId);

    expect((await answer(first.id, true)).status).toBe(200);
    const parked = await getRun(run.id);
    expect(parked.status).toBe('awaiting_input');
    const secondId = parked.required_action.decision_id as string;
    expect(secondId).not.toBe(first.id);
    expect(await getDecision(secondId)).toMatchObject({
      status: 'pending',
      decider_id: null,
    });
    expect(callsTo('/act-7')).toHaveLength(0);

    expect((await answer(secondId, true)).status).toBe(200);
    expect((await getRun(run.id)).status).toBe('completed');
    expect(callsTo('/act-7')).toHaveLength(1);
  });

  test("a person's refusal mid-chain stops it", async () => {
    const personId = await approvalDecider({});
    const run = await runGated({
      path: '/act-8',
      guardrailIds: [
        await guardrail(),
        await guardrail({ deciderId: personId }),
      ],
    });

    expect(
      (await answer(run.required_action?.decision_id as string, false)).status
    ).toBe(200);
    expect((await getRun(run.id)).status).toBe('completed');
    expect(callsTo('/act-8')).toHaveLength(0);
  });

  test('a machine that escalates holds the call for a person', async () => {
    const deciderId = await approvalDecider({
      path: '/escalate-9',
      answer: { approved: false },
      escalation: {
        when: { '==': [{ var: 'approval' }, false] },
        expires_in: 3600,
      },
    });
    const run = await runGated({
      path: '/act-9',
      guardrailIds: [await guardrail({ deciderId })],
    });

    expect(run.status).toBe('awaiting_input');
    const held = await getDecision(run.required_action?.decision_id as string);
    expect(held).toMatchObject({ status: 'pending', decider_id: deciderId });

    expect((await answer(held.id, true)).status).toBe(200);
    expect((await getRun(run.id)).status).toBe('completed');
    expect(callsTo('/act-9')).toHaveLength(1);
  });

  test("an approver's edited arguments are what the call runs with", async () => {
    const deciderId = await approvalDecider({
      path: '/edit-10',
      answer: { approved: true, arguments: { amount: 40 } },
    });
    await runGated({
      path: '/act-10',
      guardrailIds: [await guardrail({ deciderId })],
    });

    expect(callsTo('/act-10')).toEqual([{ amount: 40 }]);
  });
});
