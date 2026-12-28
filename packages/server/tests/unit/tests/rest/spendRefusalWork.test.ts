import { declareOrganizationQuotaRefusals } from 'src/errors';
import { drainEvalQueueOnce } from 'src/lib/evaluationWorker';
import { flushPlaybookExecutions } from 'src/lib/playbookWorker';

import { setupProjectWithUsers, testGrant } from '../../fixtures/bootstrap';
import { ledgerClient } from '../../fixtures/ledgers';
import { createPlaybookCase } from '../../fixtures/playbookCase';
import { pollUntil } from '../../fixtures/poll';
import { freshProjectAndAgent } from '../../fixtures/quotaSeed';
import {
  startStubChatProvider,
  type StubChatProvider,
  stubCompletion,
} from '../../fixtures/stubChatProvider';
import { flushTaskAutomations } from '../../fixtures/taskAutomations';
import { authenticatedTestClient } from '../../testClient';

/**
 * Work the runtime does on its own whose payer cannot pay: a playbook case, an
 * orchestration run and a task pause and resume once it can, an eval run
 * fails. The payer is the actor's account (an actor spend binding) or the
 * organization's (a spend binding). Every turn costs 0.50 USD.
 */

const MODEL = 'spend-refusal-model';
const PREFIX_ENV = 'NATURALI_ENGINE_SYSTEM_TAG_PREFIX';

/** One turn's answer, valid as text and as the decider's structured output. */
const ANSWER = JSON.stringify({ escalate: true });

const QUESTIONS = [
  { type: 'predicate', name: 'escalate', instructions: 'Escalate?' },
];

type Executor = {
  type: string;
  id: string;
  operation_id?: string;
  input?: Record<string, unknown>;
};

type Tenant = {
  projectId: string;
  agentId: string;
  /** The case's actor; null when the organization pays. */
  actorId: string | null;
  code: string;
  /** Lets the payer pay for what is refused. */
  pay: () => Promise<void>;
};

describe('work whose payer cannot pay', () => {
  let adminToken: string;
  let ownerId: string;
  let billingProjectId: string;
  let grant: string[];
  let stub: StubChatProvider;
  let seq = 0;
  let previousPrefix: string | undefined;

  const admin = () => {
    return authenticatedTestClient(adminToken);
  };

  const create = async (path: string, body: Record<string, unknown>) => {
    const res = await admin().post(path).send(body);
    expect(res.status).toBe(201);
    return res.body as { id: string };
  };

  const read = async (path: string) => {
    const res = await admin().get(path);
    expect(res.status).toBe(200);
    return res.body;
  };

  beforeAll(async () => {
    process.env.EVAL_WORKER_DISABLED = 'true';
    previousPrefix = process.env[PREFIX_ENV];
    process.env[PREFIX_ENV] = 'billing_';
    const setup = await setupProjectWithUsers({
      prefix: 'spendwork',
      policyActions: [],
    });
    adminToken = setup.adminToken;
    ownerId = setup.userId;
    billingProjectId = setup.projectId;
    grant = await testGrant({ token: adminToken });
    stub = await startStubChatProvider({
      reply: (request) => {
        return stubCompletion({ model: request.model, content: ANSWER });
      },
    });
    const prices = await admin()
      .put('/api/v1/usage/prices')
      .send({
        prices: ['input_tokens', 'output_tokens'].map((component) => {
          return {
            provider: 'ollama',
            model: MODEL,
            component,
            unit: 'token',
            unit_price: 0.25,
            effective_from: '2020-01-01T00:00:00.000Z',
          };
        }),
      });
    expect(prices.status).toBe(200);
  }, 60_000);

  afterEach(async () => {
    await flushTaskAutomations();
    await flushPlaybookExecutions();
    declareOrganizationQuotaRefusals({ refusals: {} });
  });

  afterAll(async () => {
    delete process.env.EVAL_WORKER_DISABLED;
    if (previousPrefix === undefined) delete process.env[PREFIX_ENV];
    else process.env[PREFIX_ENV] = previousPrefix;
    await stub.close();
  });

  const project = async () => {
    seq += 1;
    const fresh = await freshProjectAndAgent({
      adminToken,
      name: `spendwork-${seq}`,
      baseUrl: stub.baseUrl,
      defaultModel: MODEL,
    });
    return { projectId: fresh.projectPublicId, agentId: fresh.agentPublicId };
  };

  /** A project whose actor's account holds nothing. */
  const actorPays = async (): Promise<Tenant & { actorId: string }> => {
    const { projectId, agentId } = await project();
    const actor = await create('/api/v1/actors', {
      project_id: projectId,
      name: `payer-${seq}`,
    });
    const key = `actor:${actor.id}`;
    const ledgers = ledgerClient({ token: adminToken, projectId });
    const ledger = await ledgers.createLedger({ unit: 'credits', scale: 2 });
    await ledgers.account(ledger.id, 'source', { min_balance: null });
    await ledgers.account(ledger.id, 'revenue', { min_balance: null });
    await ledgers.account(ledger.id, key);
    await create('/api/v1/actor-spend-bindings', {
      project_id: projectId,
      payer: { ledger_id: ledger.id },
      to: 'revenue',
      units_per_usd: '1000',
    });
    return {
      projectId,
      agentId,
      actorId: actor.id,
      code: 'ACTOR_SPEND_UNPAYABLE',
      pay: async () => {
        const res = await ledgers.transfer(ledger.id, {
          from: 'source',
          to: key,
          amount: '5000.00',
        });
        expect(res.status).toBe(201);
      },
    };
  };

  /** A project of an organization whose wallet is bound under `binding`. */
  const organizationPays = async (args: {
    funds?: string;
    binding?: Record<string, unknown>;
    code: string;
    pay: (by: {
      transfer: () => Promise<void>;
      bindingId: string;
    }) => Promise<void>;
  }): Promise<Tenant> => {
    const { projectId, agentId } = await project();
    const organization = await create('/api/v1/organizations', {
      name: `Spend work ${seq}`,
      owner_id: ownerId,
    });
    const added = await admin().put(
      `/api/v1/organizations/${organization.id}/projects/${projectId}`
    );
    expect(added.status).toBe(204);
    const ledgers = ledgerClient({
      token: adminToken,
      projectId: billingProjectId,
    });
    const ledger = await ledgers.createLedger({ unit: 'USD', scale: 2 });
    await ledgers.account(ledger.id, 'source', { min_balance: null });
    await ledgers.account(ledger.id, 'revenue', { min_balance: null });
    await ledgers.account(ledger.id, 'wallet');
    const transfer = async () => {
      const res = await ledgers.transfer(ledger.id, {
        from: 'source',
        to: 'wallet',
        amount: '5.00',
      });
      expect(res.status).toBe(201);
    };
    if (args.funds) await transfer();
    const binding = await create('/api/v1/spend-bindings', {
      payer: { ledger_id: ledger.id, key: 'wallet' },
      pays_for: { type: 'organization', id: organization.id },
      to: 'revenue',
      ...args.binding,
    });
    return {
      projectId,
      agentId,
      actorId: null,
      code: args.code,
      pay: () => {
        return args.pay({ transfer, bindingId: binding.id });
      },
    };
  };

  const walletPays = () => {
    return organizationPays({
      code: 'SPEND_UNPAYABLE',
      pay: ({ transfer }) => {
        return transfer();
      },
    });
  };

  const relayedWalletPays = () => {
    declareOrganizationQuotaRefusals({
      refusals: {
        wallet: {
          code: 'INSUFFICIENT_CREDIT',
          status: 402,
          hint: 'Add credit.',
          meta: {},
        },
      },
    });
    return organizationPays({
      code: 'INSUFFICIENT_CREDIT',
      pay: ({ transfer }) => {
        return transfer();
      },
    });
  };

  const monthlyLimitPays = () => {
    return organizationPays({
      funds: '5.00',
      binding: { monthly_limit: '0.00' },
      code: 'SPEND_LIMIT_REACHED',
      pay: async ({ bindingId }) => {
        const res = await admin()
          .patch(`/api/v1/spend-bindings/${bindingId}`)
          .send({ monthly_limit: null });
        expect(res.status).toBe(200);
      },
    });
  };

  /** A case of one node run by `executor`, once its cascade has settled. */
  const caseOf = async (args: { tenant: Tenant; executor: Executor }) => {
    const { tenant } = args;
    const playbook = await create('/api/v1/playbooks', {
      project_id: tenant.projectId,
      policy_ids: grant,
      name: `book-${seq}`,
      definition: {
        nodes: [
          {
            id: 'essay',
            title: 'Essay',
            kind: 'execute',
            inputs: [],
            executor: args.executor,
          },
        ],
      },
    });
    const created = await createPlaybookCase({
      client: admin(),
      playbookId: playbook.id,
      body: {
        subject: tenant.actorId ?? `case-${seq}`,
        ...(tenant.actorId ? { actor_id: tenant.actorId } : {}),
      },
    });
    expect(created.status).toBe(201);
    const path = `/api/v1/playbook-cases/${created.body.id}`;
    return {
      read: () => {
        return read(path);
      },
      executions: async () => {
        return (await read(`${path}/executions`)).data;
      },
      resume: async () => {
        const res = await admin().post(`${path}/resume`);
        expect(res.status).toBe(200);
        await flushPlaybookExecutions();
      },
    };
  };

  const deciderOf = (tenant: Tenant) => {
    return create('/api/v1/deciders', {
      project_id: tenant.projectId,
      policy_ids: grant,
      name: `decider-${seq}`,
      answerer: { type: 'agent', id: tenant.agentId },
      questions: QUESTIONS,
    });
  };

  describe('a playbook case', () => {
    /** Refused, resumed unpaid, then paid and resumed. */
    const expectPausesUntilPaid = async (args: {
      tenant: Tenant;
      executor: Executor;
    }) => {
      const { tenant } = args;
      const subject = await caseOf(args);

      for (const resume of [false, true]) {
        if (resume) await subject.resume();
        expect((await subject.read()).pause_requested_at).not.toBeNull();
        const executions = await subject.executions();
        expect(executions).toHaveLength(1);
        expect(executions[0]).toMatchObject({
          status: 'queued',
          error: { code: tenant.code },
          output: null,
        });
      }

      await tenant.pay();
      await subject.resume();
      const after = await subject.executions();
      expect(after).toHaveLength(1);
      expect(after[0]).toMatchObject({ status: 'completed', error: null });
      expect((await subject.read()).pause_requested_at).toBeNull();
    };

    test.each([
      ["the actor's account", actorPays],
      ["the organization's wallet", walletPays],
      ["the wallet, under the deployment's code", relayedWalletPays],
      ["the organization's monthly limit", monthlyLimitPays],
    ])('pauses an agent node refused by %s', async (_label, tenantOf) => {
      const tenant = await tenantOf();
      await expectPausesUntilPaid({
        tenant,
        executor: { type: 'agent', id: tenant.agentId },
      });
    });

    test.each([
      ["the actor's account", actorPays],
      ["the organization's wallet", walletPays],
    ])('pauses a decider node refused by %s', async (_label, tenantOf) => {
      const tenant = await tenantOf();
      const decider = await deciderOf(tenant);
      await expectPausesUntilPaid({
        tenant,
        executor: { type: 'decider', id: decider.id },
      });
    });

    test('waits on an orchestration node, whose run parks and settles it once resumed', async () => {
      const tenant = await walletPays();
      const orchestration = await create('/api/v1/orchestrations', {
        project_id: tenant.projectId,
        name: `nested-${seq}`,
        nodes: [
          {
            id: 'ask',
            type: 'agent',
            agent_id: tenant.agentId,
            input_mapping: { prompt: 'hello' },
          },
        ],
        edges: [],
      });
      const subject = await caseOf({
        tenant,
        executor: { type: 'orchestration', id: orchestration.id },
      });

      expect((await subject.read()).pause_requested_at).toBeNull();
      const [parked] = await subject.executions();
      expect(parked.status).toBe('running');
      const path = `/api/v1/orchestration-runs/${parked.run_id}`;
      expect((await read(path)).pause_reason).toMatch('SPEND_UNPAYABLE: ');

      await tenant.pay();
      expect((await admin().post(`${path}/resume`)).status).toBe(200);
      const settled = await pollUntil({
        read: async () => {
          return (await subject.executions())[0];
        },
        done: (execution) => {
          return execution.status !== 'running';
        },
      });
      expect(settled.status).toBe('completed');
    });

    test('fails a node a quota refuses', async () => {
      const tenant = await actorPays();
      await tenant.pay();
      await create('/api/v1/quotas', {
        project_id: tenant.projectId,
        scope: 'project',
        metric: 'runs',
        window: 'calendar_month',
        limit: 1,
      });
      const spent = await admin()
        .post(`/api/v1/agents/${tenant.agentId}/generate?wait=true`)
        .send({ messages: [{ role: 'user', content: 'hello' }] });
      expect(spent.status).toBe(200);

      const subject = await caseOf({
        tenant,
        executor: { type: 'agent', id: tenant.agentId },
      });

      expect((await subject.read()).pause_requested_at).toBeNull();
      expect((await subject.executions())[0]).toMatchObject({
        status: 'failed',
        error: { code: 'QUOTA_EXCEEDED' },
      });
    });
  });

  describe('an orchestration run', () => {
    const runOf = async (args: { tenant: Tenant; node: object }) => {
      const orchestration = await create('/api/v1/orchestrations', {
        project_id: args.tenant.projectId,
        name: `steps-${seq}`,
        nodes: [
          {
            id: 'ask',
            retry: { max_attempts: 3, backoff: { delay_ms: 0 } },
            ...args.node,
          },
        ],
        edges: [],
      });
      const run = await admin()
        .post('/api/v1/orchestration-runs')
        .send({ orchestration_id: orchestration.id, wait: true });
      expect(run.status).toBe(201);
      return run.body;
    };

    const expectParksUntilPaid = async (args: {
      tenant: Tenant;
      node: object;
    }) => {
      const parked = await runOf(args);
      expect(parked.status).toBe('awaiting_input');
      expect(parked.required_action.type).toBe('paused');
      expect(parked.pause_reason).toMatch(`${args.tenant.code}: `);

      await args.tenant.pay();
      const path = `/api/v1/orchestration-runs/${parked.id}`;
      expect((await admin().post(`${path}/resume`)).status).toBe(200);
      const settled = await pollUntil({
        read: () => {
          return read(path);
        },
        done: (run) => {
          return run.status === 'completed' || run.status === 'failed';
        },
      });
      expect(settled.status).toBe('completed');
      expect(settled.pause_reason).toBeNull();
    };

    test('parks an agent node and completes once paid', async () => {
      const tenant = await walletPays();
      await expectParksUntilPaid({
        tenant,
        node: {
          type: 'agent',
          agent_id: tenant.agentId,
          input_mapping: { prompt: 'hello' },
        },
      });
    });

    test.each(['decider', 'inline questions'])(
      'parks a decision node on a %s and completes once paid',
      async (kind) => {
        const tenant = await walletPays();
        await expectParksUntilPaid({
          tenant,
          node: {
            type: 'decision',
            input: 'hello',
            ...(kind === 'decider'
              ? { decider_id: (await deciderOf(tenant)).id }
              : {
                  questions: QUESTIONS,
                  answerer: { type: 'agent', id: tenant.agentId },
                }),
          },
        });
      }
    );
  });

  test("a task's automation pauses and dispatches once paid", async () => {
    const tenant = await walletPays();
    const workflow = await create('/api/v1/workflows', {
      project_id: tenant.projectId,
      name: `flow-${seq}`,
      states: [
        { name: 'idea', initial: true },
        {
          name: 'writing',
          on_enter: {
            dispatch: {
              kind: 'agent',
              agent_id: tenant.agentId,
              input_mapping: { prompt: 'write' },
            },
          },
        },
      ],
      transitions: [{ name: 'to_writing', from: ['idea'], to: 'writing' }],
    });
    const task = await create('/api/v1/tasks', {
      project_id: tenant.projectId,
      workflow_id: workflow.id,
      title: 't',
    });
    const path = `/api/v1/tasks/${task.id}`;

    await admin()
      .post(`${path}/transitions`)
      .send({ transition: 'to_writing' });
    await flushTaskAutomations();
    const paused = await read(path);
    expect(paused.automation_status).toBe('paused');
    expect(paused.pause_reason).toMatch('SPEND_UNPAYABLE: ');

    await tenant.pay();
    expect((await admin().post(`${path}/resume`)).status).toBe(200);
    await flushTaskAutomations();
    expect(await read(path)).toMatchObject({
      pause_requested_at: null,
      automation_status: 'completed',
    });
  });

  describe('an eval run', () => {
    const runOf = async (args: {
      tenant: Tenant;
      targetAgentId: string;
      scorer: object;
    }) => {
      const { tenant } = args;
      const dataset = await create('/api/v1/datasets', {
        project_id: tenant.projectId,
        name: `set-${seq}`,
      });
      await create(`/api/v1/datasets/${dataset.id}/items`, {
        input: [{ role: 'user', content: 'one' }],
      });
      const evaluation = await create('/api/v1/evals', {
        policy_ids: grant,
        project_id: tenant.projectId,
        name: `eval-${seq}`,
        agent_id: args.targetAgentId,
        dataset_id: dataset.id,
        scorers: [args.scorer],
      });
      const run = await create(`/api/v1/evals/${evaluation.id}/runs`, {
        wait: false,
      });
      await drainEvalQueueOnce();
      return read(`/api/v1/evals/${evaluation.id}/runs/${run.id}`);
    };

    test('stops, failed with the refusal of its target', async () => {
      const tenant = await walletPays();
      const run = await runOf({
        tenant,
        targetAgentId: tenant.agentId,
        scorer: { type: 'contains', name: 'contains', value: 'x' },
      });
      expect(run).toMatchObject({
        status: 'failed',
        error: { code: 'SPEND_UNPAYABLE' },
      });
    });

    test("stops, failed with the refusal of a scorer's decider", async () => {
      const tenant = await organizationPays({
        binding: {
          charges: { provider_system_tags: { billing_class: ['platform'] } },
        },
        code: 'SPEND_UNPAYABLE',
        pay: ({ transfer }) => {
          return transfer();
        },
      });
      const provider = await create('/api/v1/ai-providers', {
        project_id: tenant.projectId,
        name: `charged-${seq}`,
        provider: 'ollama',
        default_model: MODEL,
        base_url: stub.baseUrl,
      });
      const tagged = await admin()
        .put(`/api/v1/ai-providers/${provider.id}/system-tags`)
        .send({ billing_class: 'platform' });
      expect(tagged.status).toBe(200);
      const charged = await create('/api/v1/agents', {
        project_id: tenant.projectId,
        ai_provider_id: provider.id,
        name: `charged-${seq}`,
      });
      const decider = await deciderOf({ ...tenant, agentId: charged.id });

      const run = await runOf({
        tenant,
        targetAgentId: tenant.agentId,
        scorer: {
          type: 'decider',
          name: 'review',
          decider_id: decider.id,
          score: { var: 'answers_by_name.escalate.probability' },
          pass_threshold: 0.5,
        },
      });
      expect(run).toMatchObject({
        status: 'failed',
        error: { code: 'SPEND_UNPAYABLE' },
      });
    });
  });

  describe('a request', () => {
    test('is answered the refusal', async () => {
      const tenant = await walletPays();
      const res = await admin()
        .post(`/api/v1/agents/${tenant.agentId}/generate?wait=true`)
        .send({ messages: [{ role: 'user', content: 'hello' }] });
      expect(res.status).toBe(402);
      expect(res.body.error.code).toBe('SPEND_UNPAYABLE');
    });

    test('for a decision leaves it failed with the refusal', async () => {
      const tenant = await walletPays();
      const decider = await deciderOf(tenant);
      const res = await admin()
        .post(`/api/v1/deciders/${decider.id}/decisions`)
        .send({ input: 'hello', wait: true });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        status: 'failed',
        error: { code: 'SPEND_UNPAYABLE' },
      });
    });

    test('a builtin tool call makes, refused, fails its node', async () => {
      const tenant = await walletPays();
      const tool = await create('/api/v1/tools', {
        project_id: tenant.projectId,
        name: `builtin-${seq}`,
        type: 'builtin',
        actions: ['create-agent-generation'],
      });

      const subject = await caseOf({
        tenant,
        executor: {
          type: 'tool',
          id: tool.id,
          operation_id: 'create-agent-generation',
          input: {
            agent_id: tenant.agentId,
            messages: [{ role: 'user', content: 'hello' }],
            wait: true,
          },
        },
      });

      expect((await subject.read()).pause_requested_at).toBeNull();
      expect((await subject.executions())[0]).toMatchObject({
        status: 'failed',
        error: { code: 'SPEND_UNPAYABLE' },
      });
    });
  });
});
