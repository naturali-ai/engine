import crypto from 'node:crypto';

import { db } from 'src/db';
import { deleteActor } from 'src/lib/actorDeletion';
import { actorTokenAudience } from 'src/lib/actorIssuer';

import { joinActors } from '../../fixtures/actorUnions';
import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import {
  createTurnScript,
  requestsOfTurn,
  startChatCompletionStub,
} from '../../fixtures/chatCompletionStub';
import { authenticatedTestClient } from '../../testClient';

const RUN_ACTIONS = [
  'orchestrations:CancelRun',
  'orchestrations:GetRun',
  'orchestrations:ListRuns',
  'orchestrations:PauseRun',
  'orchestrations:ResumeRun',
  'orchestrations:StartRun',
];

/** Every route of one run, as `method path-suffix`. */
const ITEM_ROUTES = [
  ['get', ''],
  ['get', '/node-executions'],
  ['post', '/cancel'],
  ['post', '/pause'],
  ['post', '/resume'],
] as const;

const script = createTurnScript();
const stubPromise = startChatCompletionStub({ reply: script.reply });

/**
 * A request serving an actor reaches the runs whose stored authority serves
 * that actor only (`rest/v1/servedActor.ts`).
 */
describe('Orchestration runs a request serving an actor reaches', () => {
  let adminToken: string;
  let projectId: string;
  let policyId: string;
  let orchestrationId: string;
  let nestingId: string;
  let actorA: string;
  let tokenA: string;
  let tokenB: string;
  let mine: string[];
  let theirs: string;
  let nobodys: string;

  const asAdmin = () => {
    return authenticatedTestClient(adminToken);
  };

  const create = async (path: string, body: object): Promise<string> => {
    const res = await asAdmin()
      .post(`/api/v1/${path}`)
      .send({ project_id: projectId, ...body });
    expect(res.status).toBe(201);
    return res.body.id;
  };

  const tokenOf = async (actorId: string): Promise<string> => {
    const res = await asAdmin()
      .post('/api/v1/actor-tokens')
      .send({
        actor_id: actorId,
        audience: actorTokenAudience(),
        policy_ids: [policyId],
      });
    expect(res.status).toBe(201);
    return res.body.access_token;
  };

  const start = async (args: {
    token: string;
    orchestration?: string;
    key?: string;
  }) => {
    const request = authenticatedTestClient(args.token).post(
      '/api/v1/orchestration-runs'
    );
    if (args.key) request.set('Idempotency-Key', args.key);
    return request.send({
      orchestration_id: args.orchestration ?? orchestrationId,
      wait: true,
    });
  };

  const started = async (args: Parameters<typeof start>[0]) => {
    const res = await start(args);
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const list = async (args: { token: string; query?: string }) => {
    const res = await authenticatedTestClient(args.token).get(
      `/api/v1/orchestration-runs?${args.query ?? 'limit=100'}`
    );
    expect(res.status).toBe(200);
    return res.body as {
      data: { id: string }[];
      next_cursor: string | null;
      has_more: boolean;
    };
  };

  const idsOf = (page: { data: { id: string }[] }): string[] => {
    return page.data.map((run) => {
      return run.id;
    });
  };

  beforeAll(async () => {
    process.env.TOOL_ASSERTION_PRIVATE_KEY = crypto
      .generateKeyPairSync('ed25519')
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    const setup = await setupProjectWithUsers({
      prefix: 'runservedactor',
      policyActions: [],
    });
    adminToken = setup.adminToken;
    projectId = setup.projectId;
    policyId = await create('policies', {
      document: { statement: [{ effect: 'Allow', action: RUN_ACTIONS }] },
    });
    orchestrationId = await create('orchestrations', {
      name: 'run-served',
      nodes: [{ id: 'start', type: 'transform', expression: 'x' }],
      edges: [],
    });
    nestingId = await create('orchestrations', {
      name: 'run-served-nesting',
      nodes: [
        {
          id: 'child',
          type: 'sub_orchestration',
          orchestration_id: orchestrationId,
        },
      ],
      edges: [],
    });
    actorA = await create('actors', { name: 'A' });
    tokenA = await tokenOf(actorA);
    tokenB = await tokenOf(await create('actors', { name: 'B' }));

    // Interleaved, so a page cut before the narrowing would come up short.
    mine = [await started({ token: tokenA })];
    theirs = await started({ token: tokenB });
    mine.unshift(await started({ token: tokenA }));
    nobodys = await started({ token: adminToken });
    mine.unshift(await started({ token: tokenA }));
    await started({ token: tokenB });
  });

  afterAll(async () => {
    await (await stubPromise).close();
  });

  describe('GET /api/v1/orchestration-runs', () => {
    test("lists only the actor's own, newest first", async () => {
      expect(idsOf(await list({ token: tokenA }))).toEqual(mine);
    });

    test('its pages are full and end with the last of them', async () => {
      const first = await list({ token: tokenA, query: 'limit=2' });
      expect(idsOf(first)).toEqual(mine.slice(0, 2));
      expect(first.next_cursor).not.toBeNull();
      const second = await list({
        token: tokenA,
        query: `limit=2&cursor=${encodeURIComponent(first.next_cursor!)}`,
      });
      expect(idsOf(second)).toEqual(mine.slice(2));
      expect(second.next_cursor).toBeNull();
    });

    test("another actor's run as parent narrows to nothing", async () => {
      const parent = await started({ token: tokenB, orchestration: nestingId });
      const query = `parent_orchestration_run_id=${parent}`;
      expect((await list({ token: tokenA, query })).data).toEqual([]);
      expect((await list({ token: tokenB, query })).data).toHaveLength(1);
    });

    test('a child run serves the actor of its parent', async () => {
      const person = await create('actors', { name: 'nesting' });
      const token = await tokenOf(person);
      const parent = await started({ token, orchestration: nestingId });
      const children = await list({
        token,
        query: `parent_orchestration_run_id=${parent}`,
      });
      expect(children.data).toHaveLength(1);
      expect((await list({ token })).data).toHaveLength(2);
    });

    test('a request serving no actor lists every one', async () => {
      expect(idsOf(await list({ token: adminToken }))).toEqual(
        expect.arrayContaining([...mine, theirs, nobodys])
      );
    });
  });

  describe('a route of one run', () => {
    test.each(ITEM_ROUTES)(
      '%s %s of a run of another actor, or of none, is 404',
      async (method, suffix) => {
        for (const run of [theirs, nobodys]) {
          const res = await authenticatedTestClient(tokenA)[method](
            `/api/v1/orchestration-runs/${run}${suffix}`
          );
          expect(res.status).toBe(404);
          expect(res.body.error.code).toBe('ORCHESTRATION_RUN_NOT_FOUND');
        }
      }
    );

    test.each(ITEM_ROUTES)(
      "%s %s of the actor's own reaches the run",
      async (method, suffix) => {
        const res = await authenticatedTestClient(tokenA)[method](
          `/api/v1/orchestration-runs/${mine[0]}${suffix}`
        );
        expect(res.status).not.toBe(403);
        expect(res.status).not.toBe(404);
      }
    );

    test('a request serving no actor reads any', async () => {
      for (const run of [mine[0], theirs, nobodys]) {
        const res = await asAdmin().get(`/api/v1/orchestration-runs/${run}`);
        expect(res.status).toBe(200);
      }
    });
  });

  test("an idempotency key never answers another actor's run", async () => {
    const key = crypto.randomUUID();
    const run = await started({ token: tokenA, key });

    const other = await start({ token: tokenB, key });
    expect(other.status).toBe(409);
    expect(JSON.stringify(other.body)).not.toContain(run);

    for (const token of [tokenA, adminToken]) {
      const again = await start({ token, key });
      expect(again.status).toBe(200);
      expect(again.body.id).toBe(run);
    }
  });

  test('the runs of an actor joined into another are the other’s', async () => {
    const stays = await create('actors', { name: 'stays' });
    const goes = await create('actors', { name: 'goes' });
    const run = await started({ token: await tokenOf(goes) });
    await joinActors({ from: goes, into: stays, shape: 'accounts' });

    const token = await tokenOf(stays);
    expect(idsOf(await list({ token }))).toEqual([run]);
    const res = await authenticatedTestClient(token).get(
      `/api/v1/orchestration-runs/${run}`
    );
    expect(res.status).toBe(200);
  });

  test('the runs of a deleted actor stay, of nobody', async () => {
    const person = await create('actors', { name: 'leaving' });
    const run = await started({ token: await tokenOf(person) });
    await deleteActor({ named: person });

    const row = await db.OrchestrationRun.findOne({
      where: { publicId: run },
    });
    expect(row).toMatchObject({ actorId: null });
  });

  describe('a session turn that starts a run, then polls it', () => {
    let agentId: string;
    let toolName: string;

    /** A turn in a session of its own: the script acts on none answered yet. */
    const turn = async (args: {
      actorId: string;
      action: string;
      arguments: Record<string, unknown>;
    }): Promise<string> => {
      const marker = script.arm([
        { name: `${toolName}_${args.action}`, arguments: args.arguments },
      ]);
      const opened = await asAdmin()
        .post('/api/v1/sessions')
        .send({ agent_id: agentId, actor_id: args.actorId });
      const session = `/api/v1/sessions/${opened.body.id}`;
      await asAdmin()
        .post(`${session}/messages`)
        .send({ message: `Do it. ${marker}` });
      const res = await asAdmin().post(`${session}/generate?wait=true`);
      expect(res.status).toBe(200);
      const { requests } = await stubPromise;
      const [answered] = requestsOfTurn({ requests, marker }).slice(-1);
      return answered.messages
        .filter((message) => {
          return message.role === 'tool';
        })
        .map((message) => {
          return String(message.content);
        })
        .join('\n');
    };

    beforeAll(async () => {
      const providerId = await create('ai-providers', {
        name: 'stub',
        provider: 'ollama',
        default_model: 'stub-model',
        base_url: (await stubPromise).baseUrl,
      });
      toolName = `t${crypto.randomUUID().slice(0, 8)}`;
      const toolId = await create('tools', {
        name: toolName,
        type: 'builtin',
        actions: [
          'start-orchestration-run',
          'get-orchestration-run',
          'list-orchestration-runs',
        ],
      });
      agentId = await create('agents', {
        ai_provider_id: providerId,
        name: 'poller',
        max_steps: 3,
        tool_bindings: [{ tool_id: toolId }],
      });
    });

    test('reads the run it started, and no other', async () => {
      const actorId = await create('actors', { name: 'polling' });

      const answer = await turn({
        actorId,
        action: 'start-orchestration-run',
        arguments: { orchestration_id: orchestrationId },
      });
      const [run] = answer.match(/orch_run_\w+/) ?? [];
      expect(run).toBeDefined();

      const poll = (id: string) => {
        return turn({
          actorId,
          action: 'get-orchestration-run',
          arguments: { orchestration_run_id: id },
        });
      };
      expect(await poll(run!)).toContain(run);
      expect(await poll(theirs)).toContain('ORCHESTRATION_RUN_NOT_FOUND');

      const listed = await turn({
        actorId,
        action: 'list-orchestration-runs',
        arguments: {},
      });
      expect(listed).toContain(run);
      expect(listed).not.toContain(theirs);
    });
  });
});
