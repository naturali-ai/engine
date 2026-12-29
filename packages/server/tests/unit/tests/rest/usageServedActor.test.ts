import crypto from 'node:crypto';

import { db } from 'src/db';
import { actorTokenAudience } from 'src/lib/actorIssuer';
import { serializeWorkAuthority } from 'src/lib/workAuthority';

import { joinActors } from '../../fixtures/actorUnions';
import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { seedUsageEvent } from '../../fixtures/quotaSeed';
import { ORPHAN_AUTHORITY } from '../../fixtures/workAuthority';
import { authenticatedTestClient } from '../../testClient';

const ACTOR_ACTIONS = [
  'usage:GetAggregate',
  'usage:GetReceipt',
  'usage:ListEvents',
];

const GROUP_BYS = [
  'model',
  'ai_provider',
  'agent',
  'orchestration_run',
  'day',
  'meter_type',
  'actor',
  'session',
  'source',
  'tool',
];

/** One actor's spend: a generation's event and a run's. */
type Work = { events: string[]; generation: string; run: string };

/**
 * A request serving an actor reads the usage that actor's work metered only
 * (`rest/v1/servedActor.ts`).
 */
describe('Usage a request serving an actor reaches', () => {
  let adminToken: string;
  let actorToken: string;
  let projectId: string;
  let projectDbId: number;
  let agentDbId: number;
  let orchestrationDbId: number;
  let actorA: string;
  let actorB: string;
  let mine: Work;
  let theirs: Work;
  let nobodys: Work;

  const asAdmin = () => {
    return authenticatedTestClient(adminToken);
  };
  const asActor = () => {
    return authenticatedTestClient(actorToken);
  };

  const create = async (path: string, body: object): Promise<string> => {
    const res = await asAdmin()
      .post(`/api/v1/${path}`)
      .send({ project_id: projectId, ...body });
    expect(res.status).toBe(201);
    return res.body.id;
  };

  const runServing = async (actorId: string | null): Promise<string> => {
    const run = await db.OrchestrationRun.create({
      orchestrationId: orchestrationDbId,
      orchestrationVersion: 1,
      projectId: projectDbId,
      authority: serializeWorkAuthority({
        ...ORPHAN_AUTHORITY,
        project: projectId,
        actor: actorId,
      }),
    });
    return run.publicId;
  };

  const work = async (args: {
    name: string;
    actorId: string | null;
  }): Promise<Work> => {
    const actor = args.actorId
      ? await db.Actor.findOne({ where: { publicId: args.actorId } })
      : null;
    const trace = await db.Trace.create({
      projectId: projectDbId,
      agentId: agentDbId,
      fileId: null,
      stepCount: 0,
    });
    const generation = await db.Generation.create({
      publicId: `gen_usage_served_${args.name}`,
      projectId: projectDbId,
      agentId: agentDbId,
      traceId: trace.id,
      startedByActorId: actor?.id ?? null,
      status: 'completed',
      startedAt: new Date(),
      completedAt: new Date(),
      lastActivityAt: new Date(),
      stopReason: 'stop',
    });
    const run = await runServing(args.actorId);
    const runRow = await db.OrchestrationRun.findOne({
      where: { publicId: run },
    });
    const events = [
      await seedUsageEvent({
        projectInternalId: projectDbId,
        actorInternalId: actor?.id ?? null,
        work: { generationId: generation.id },
        model: `model-${args.name}`,
        costUsd: '1',
        tokens: { input: 10 },
      }),
      await seedUsageEvent({
        projectInternalId: projectDbId,
        actorInternalId: actor?.id ?? null,
        work: { orchestrationRunId: runRow!.id },
        model: `model-${args.name}`,
        costUsd: '2',
        tokens: { input: 10 },
      }),
    ];
    return {
      events: events.map((event) => {
        return event.publicId;
      }),
      generation: generation.publicId,
      run,
    };
  };

  beforeAll(async () => {
    process.env.TOOL_ASSERTION_PRIVATE_KEY = crypto
      .generateKeyPairSync('ed25519')
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    const setup = await setupProjectWithUsers({
      prefix: 'usageservedactor',
      policyActions: [],
    });
    adminToken = setup.adminToken;
    projectId = setup.projectId;
    projectDbId = (await db.Project.findOne({
      where: { publicId: projectId },
    }))!.id;

    const providerId = await create('ai-providers', {
      name: 'usage-served-provider',
      provider: 'ollama',
      default_model: 'llama3.2',
    });
    const agentId = await create('agents', {
      ai_provider_id: providerId,
      name: 'usage-served-agent',
    });
    agentDbId = (await db.Agent.findOne({ where: { publicId: agentId } }))!.id;
    const orchestrationId = await create('orchestrations', {
      name: 'usage-served-orchestration',
      nodes: [{ id: 'start', type: 'transform', expression: 'x' }],
      edges: [],
    });
    orchestrationDbId = (await db.Orchestration.findOne({
      where: { publicId: orchestrationId },
    }))!.id;

    actorA = await create('actors', { name: 'A' });
    actorB = await create('actors', { name: 'B' });
    mine = await work({ name: 'mine', actorId: actorA });
    theirs = await work({ name: 'theirs', actorId: actorB });
    nobodys = await work({ name: 'nobodys', actorId: null });

    const policyId = await create('policies', {
      document: { statement: [{ effect: 'Allow', action: ACTOR_ACTIONS }] },
    });
    const minted = await asAdmin()
      .post('/api/v1/actor-tokens')
      .send({
        actor_id: actorA,
        audience: actorTokenAudience(),
        policy_ids: [policyId],
      });
    expect(minted.status).toBe(201);
    actorToken = minted.body.access_token;
  });

  describe('GET /api/v1/usage/events', () => {
    const idsOf = (body: { data: { id: string }[] }): string[] => {
      return body.data
        .map((event) => {
          return event.id;
        })
        .sort();
    };

    test("lists only the actor's own", async () => {
      const res = await asActor().get('/api/v1/usage/events');
      expect(res.status).toBe(200);
      expect(idsOf(res.body)).toEqual([...mine.events].sort());
    });

    test("another actor's generation narrows to nothing", async () => {
      const res = await asActor().get(
        `/api/v1/usage/events?generation_id=${theirs.generation}`
      );
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual([]);
    });

    test('a request serving no actor lists every one', async () => {
      const res = await asAdmin().get('/api/v1/usage/events?limit=100');
      expect(idsOf(res.body)).toEqual(
        expect.arrayContaining([
          ...mine.events,
          ...theirs.events,
          ...nobodys.events,
        ])
      );
    });
  });

  describe('GET /api/v1/usage/aggregate', () => {
    test.each(GROUP_BYS)(
      "group_by=%s counts only the actor's own",
      async (groupBy) => {
        const res = await asActor().get(
          `/api/v1/usage/aggregate?group_by=${groupBy}`
        );
        expect(res.status).toBe(200);
        expect(res.body.filters.actor_id).toBe(actorA);
        expect(res.body.totals).toMatchObject({
          cost_usd: 3,
          event_count: 2,
          input_tokens: 20,
        });
        const counted = res.body.groups.data.reduce(
          (sum: number, group: { event_count: number }) => {
            return sum + group.event_count;
          },
          0
        );
        expect(counted).toBe(2);
      }
    );

    test('the totals and the distinct counts without group_by are the actor’s', async () => {
      const res = await asActor().get(
        '/api/v1/usage/aggregate?include=distinct'
      );
      expect(res.body.totals.event_count).toBe(2);
      expect(res.body.totals.distinct).toMatchObject({
        actors: 1,
        generations: 1,
        orchestration_runs: 1,
      });
    });

    test('a request serving no actor counts the whole project', async () => {
      const res = await asAdmin().get(
        `/api/v1/usage/aggregate?project_id=${projectId}`
      );
      expect(res.body.totals).toMatchObject({ cost_usd: 9, event_count: 6 });
      expect(res.body.filters.actor_id).toBeNull();
    });
  });

  describe.each(['events', 'aggregate'])('actor_id on usage/%s', (read) => {
    test('naming another actor is 400 ACTOR_MISMATCH', async () => {
      const res = await asActor().get(
        `/api/v1/usage/${read}?actor_id=${actorB}`
      );
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('ACTOR_MISMATCH');
    });

    test('naming the served actor is allowed', async () => {
      const res = await asActor().get(
        `/api/v1/usage/${read}?actor_id=${actorA}`
      );
      expect(res.status).toBe(200);
    });
  });

  describe('GET /api/v1/usage/receipt', () => {
    const receipt = (query: string) => {
      return asActor().get(`/api/v1/usage/receipt?${query}`);
    };
    const outside: [string, () => Work][] = [
      [
        "another actor's",
        () => {
          return theirs;
        },
      ],
      [
        "no actor's",
        () => {
          return nobodys;
        },
      ],
    ];

    test.each(outside)('%s generation is 404', async (_label, target) => {
      const res = await receipt(`generation_id=${target().generation}`);
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('RESOURCE_NOT_FOUND');
    });

    test.each(outside)(
      '%s orchestration run is 404',
      async (_label, target) => {
        const res = await receipt(`orchestration_run_id=${target().run}`);
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('RESOURCE_NOT_FOUND');
      }
    );

    test('a run that does not exist is 404 with the same code', async () => {
      const res = await receipt('orchestration_run_id=orch_run_doesnotexist');
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('RESOURCE_NOT_FOUND');
    });

    test('a run holding no authority is no actor’s', async () => {
      await db.OrchestrationRun.update(
        { authority: null },
        { where: { publicId: nobodys.run }, individualHooks: true }
      );
      const res = await receipt(`orchestration_run_id=${nobodys.run}`);
      expect(res.status).toBe(404);
    });

    test("the actor's own are 200", async () => {
      const generation = await receipt(`generation_id=${mine.generation}`);
      expect(generation.status).toBe(200);
      expect(generation.body.totals.cost_usd).toBe(1);
      const run = await receipt(`orchestration_run_id=${mine.run}`);
      expect(run.status).toBe(200);
      expect(run.body.totals.cost_usd).toBe(2);
    });

    test('a run started for an actor joined into the served one is 200', async () => {
      const joined = await create('actors', { name: 'joined' });
      const run = await runServing(joined);
      await joinActors({ from: joined, into: actorA, shape: 'accounts' });
      const res = await receipt(`orchestration_run_id=${run}`);
      expect(res.status).toBe(200);
    });

    test('naming neither is 400', async () => {
      expect((await receipt('')).status).toBe(400);
    });

    test('a request serving no actor reads any', async () => {
      const generation = await asAdmin().get(
        `/api/v1/usage/receipt?generation_id=${theirs.generation}`
      );
      expect(generation.status).toBe(200);
      const run = await asAdmin().get(
        `/api/v1/usage/receipt?orchestration_run_id=${theirs.run}`
      );
      expect(run.status).toBe(200);
    });
  });
});
