import crypto from 'node:crypto';

import { db } from 'src/db';
import { actorTokenAudience } from 'src/lib/actorIssuer';
import { isActorsGeneration } from 'src/lib/generationActor';
import { isActorsTrace } from 'src/lib/traceActor';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient, testClient } from '../../testClient';

const ACTOR_ACTIONS = [
  'agents:CreateAgentGeneration',
  'evaluations:CreateDatasetItem',
  'generations:GetGeneration',
  'generations:ListGenerations',
  'generations:PurgeGenerationContent',
  'generations:ResumeGeneration',
  'generations:UpdateGeneration',
  'traces:GetTrace',
  'traces:GetTraceTree',
  'traces:ListTraces',
  'traces:PurgeTraceContent',
];

type Turn = { generation: string; trace: string };

const idsOf = (body: { data: { id: string }[] }): string[] => {
  return body.data.map((each) => {
    return each.id;
  });
};

/**
 * A request serving an actor reaches only the generations that actor started
 * and the traces holding no one else's (`rest/v1/servedActor.ts`).
 */
describe('Generations and traces a request serving an actor reaches', () => {
  let adminToken: string;
  let projectId: string;
  let agentId: string;
  let agentDbId: number;
  let projectDbId: number;
  let datasetId: string;
  let actorA: string;
  let actorB: string;
  let actorToken: string;
  let mine: Turn;
  let theirs: Turn;
  let nobodys: Turn;
  /** Actor A's generation grouped under a trace of B's. */
  let grouped: Turn;
  /** Actor A's trace, nested under one of B's. */
  let nested: Turn;
  /** Actor B's trace, nested under `mine`. */
  let theirChild: Turn;

  const asAdmin = () => {
    return authenticatedTestClient(adminToken);
  };
  const asActor = () => {
    return authenticatedTestClient(actorToken);
  };

  const createActor = async (name: string): Promise<string> => {
    const res = await asAdmin()
      .post('/api/v1/actors')
      .send({ project_id: projectId, name });
    expect(res.status).toBe(201);
    return res.body.id;
  };

  const traceRow = async (publicId: string) => {
    const row = await db.Trace.findOne({ where: { publicId } });
    expect(row).not.toBeNull();
    return row!;
  };

  const turn = async (args: {
    name: string;
    actorId: string | null;
    traceId?: string;
    parentTraceId?: string;
  }): Promise<Turn> => {
    const actor = args.actorId
      ? await db.Actor.findOne({ where: { publicId: args.actorId } })
      : null;
    const parent = args.parentTraceId
      ? await traceRow(args.parentTraceId)
      : null;
    const trace = args.traceId
      ? await traceRow(args.traceId)
      : await db.Trace.create({
          publicId: `trc_served_${args.name}`,
          projectId: projectDbId,
          agentId: agentDbId,
          fileId: null,
          stepCount: 0,
          parentTraceId: parent?.id ?? null,
          rootTraceId: parent?.id ?? null,
        });
    const generation = await db.Generation.create({
      publicId: `gen_served_${args.name}`,
      projectId: projectDbId,
      agentId: agentDbId,
      traceId: trace.id,
      startedByActorId: actor?.id ?? null,
      status: 'completed',
      startedAt: new Date(),
      completedAt: new Date(),
      lastActivityAt: new Date(),
      stopReason: 'stop',
      metadata: { secret: args.name },
    });
    return { generation: generation.publicId, trace: trace.publicId };
  };

  beforeAll(async () => {
    process.env.TOOL_ASSERTION_PRIVATE_KEY = crypto
      .generateKeyPairSync('ed25519')
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    const setup = await setupProjectWithUsers({
      prefix: 'generationservedactor',
      policyActions: [],
    });
    adminToken = setup.adminToken;
    projectId = setup.projectId;
    projectDbId = (await db.Project.findOne({
      where: { publicId: projectId },
    }))!.id;

    const provider = await asAdmin().post('/api/v1/ai-providers').send({
      project_id: projectId,
      name: 'served-generation-provider',
      provider: 'ollama',
      default_model: 'llama3.2',
    });
    const agent = await asAdmin().post('/api/v1/agents').send({
      project_id: projectId,
      ai_provider_id: provider.body.id,
      name: 'served-generation-agent',
    });
    expect(agent.status).toBe(201);
    agentId = agent.body.id;
    agentDbId = (await db.Agent.findOne({ where: { publicId: agentId } }))!.id;
    const dataset = await asAdmin()
      .post('/api/v1/datasets')
      .send({ project_id: projectId, name: 'served-generation-dataset' });
    expect(dataset.status).toBe(201);
    datasetId = dataset.body.id;

    actorA = await createActor('A');
    actorB = await createActor('B');
    mine = await turn({ name: 'mine', actorId: actorA });
    theirs = await turn({ name: 'theirs', actorId: actorB });
    nobodys = await turn({ name: 'nobodys', actorId: null });
    const shared = await turn({ name: 'shared', actorId: actorB });
    grouped = await turn({
      name: 'grouped',
      actorId: actorA,
      traceId: shared.trace,
    });
    nested = await turn({
      name: 'nested',
      actorId: actorA,
      parentTraceId: theirs.trace,
    });
    theirChild = await turn({
      name: 'their_child',
      actorId: actorB,
      parentTraceId: mine.trace,
    });

    const policy = await asAdmin()
      .post('/api/v1/policies')
      .send({
        project_id: projectId,
        document: { statement: [{ effect: 'Allow', action: ACTOR_ACTIONS }] },
      });
    expect(policy.status).toBe(201);
    const minted = await asAdmin()
      .post('/api/v1/actor-tokens')
      .send({
        actor_id: actorA,
        audience: actorTokenAudience(),
        policy_ids: [policy.body.id],
      });
    expect(minted.status).toBe(201);
    actorToken = minted.body.access_token;
  });

  const outside: [string, () => Turn][] = [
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

  describe('GET /api/v1/generations', () => {
    test("lists only the actor's own", async () => {
      const res = await asActor().get('/api/v1/generations');
      expect(res.status).toBe(200);
      expect(idsOf(res.body).sort()).toEqual(
        [mine.generation, grouped.generation, nested.generation].sort()
      );
    });

    test('naming another actor is 400 ACTOR_MISMATCH', async () => {
      const res = await asActor().get(`/api/v1/generations?actor_id=${actorB}`);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('ACTOR_MISMATCH');
    });

    test('a request serving no actor lists every one', async () => {
      const res = await asAdmin().get('/api/v1/generations?limit=100');
      expect(idsOf(res.body)).toEqual(
        expect.arrayContaining([
          mine.generation,
          theirs.generation,
          nobodys.generation,
        ])
      );
    });

    test('401 without a credential', async () => {
      const res = await testClient.get('/api/v1/generations');
      expect(res.status).toBe(401);
    });
  });

  describe.each([
    '',
    '/memory-assertions',
    '/transcript',
    '/events',
    '/events?progress_only=true',
    '/events?stream=true',
  ])('GET /api/v1/generations/:generation_id%s', (suffix) => {
    test.each(outside)('%s generation is 404', async (_label, target) => {
      const res = await asActor().get(
        `/api/v1/generations/${target().generation}${suffix}`
      );
      expect(res.status).toBe(404);
    });

    test("the actor's own is 200", async () => {
      const res = await asActor().get(
        `/api/v1/generations/${mine.generation}${suffix}`
      );
      expect(res.status).toBe(200);
    });
  });

  test.each(outside)(
    'changing or purging %s generation is 404 and leaves it',
    async (_label, target) => {
      const id = target().generation;
      const patched = await asActor()
        .patch(`/api/v1/generations/${id}`)
        .send({ metadata: { taken: true } });
      expect(patched.status).toBe(404);
      const purged = await asActor().delete(
        `/api/v1/generations/${id}/content`
      );
      expect(purged.status).toBe(404);

      const row = await db.Generation.findOne({ where: { publicId: id } });
      expect(row!.metadata).toEqual({
        secret: id.replace('gen_served_', ''),
      });
      expect(row!.contentRedactedAt).toBeNull();
    }
  );

  test.each(outside)(
    "submitting %s generation's tool outputs is 404",
    async (_label, target) => {
      const res = await asActor()
        .post(
          `/api/v1/agents/${agentId}/generate/${target().generation}/tool-outputs`
        )
        .send({ tool_outputs: [{ tool_call_id: 'call_1', output: 'x' }] });
      expect(res.status).toBe(404);
    }
  );

  test.each(outside)(
    'curating %s generation into a dataset item is refused',
    async (_label, target) => {
      const id = target().generation;
      const res = await asActor()
        .post(`/api/v1/datasets/${datasetId}/items/from-generation`)
        .send({ generation_id: id });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('GENERATION_NOT_FOUND');
    }
  );

  test('an actor that does not exist owns nothing', async () => {
    const actorId = 'actor_doesnotexist';
    expect(await isActorsGeneration({ id: nobodys.generation, actorId })).toBe(
      false
    );
    expect(await isActorsTrace({ id: nobodys.trace, actorId })).toBe(false);
  });

  describe('GET /api/v1/traces', () => {
    test("lists only traces holding no one else's generation", async () => {
      const res = await asActor().get('/api/v1/traces');
      expect(res.status).toBe(200);
      expect(idsOf(res.body).sort()).toEqual([mine.trace, nested.trace].sort());
    });

    test('naming another actor is 400 ACTOR_MISMATCH', async () => {
      const res = await asActor().get(`/api/v1/traces?actor_id=${actorB}`);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('ACTOR_MISMATCH');
    });

    test('a project credential filtering by an actor still sees shared traces', async () => {
      const res = await asAdmin().get(`/api/v1/traces?actor_id=${actorA}`);
      expect(idsOf(res.body).sort()).toEqual(
        [mine.trace, grouped.trace, nested.trace].sort()
      );
    });
  });

  describe('/api/v1/traces/:trace_id', () => {
    const outsideTraces: [string, () => Turn][] = [
      ...outside,
      [
        "a trace holding another actor's generation beside the actor's",
        () => {
          return grouped;
        },
      ],
    ];

    test.each(outsideTraces)('%s is 404', async (_label, target) => {
      const id = target().trace;
      expect((await asActor().get(`/api/v1/traces/${id}`)).status).toBe(404);
      expect((await asActor().get(`/api/v1/traces/${id}/tree`)).status).toBe(
        404
      );
      expect(
        (await asActor().delete(`/api/v1/traces/${id}/content`)).status
      ).toBe(404);
      expect((await traceRow(id)).contentRedactedAt).toBeNull();
    });

    test("the actor's own is 200, its tree without another actor's trace", async () => {
      const read = await asActor().get(`/api/v1/traces/${mine.trace}`);
      expect(read.status).toBe(200);
      const tree = await asActor().get(`/api/v1/traces/${mine.trace}/tree`);
      expect(tree.status).toBe(200);
      expect(tree.body.id).toBe(mine.trace);
      expect(tree.body.children).toEqual([]);

      const whole = await asAdmin().get(`/api/v1/traces/${mine.trace}/tree`);
      expect(idsOf({ data: whole.body.children })).toEqual([theirChild.trace]);
    });

    test("the tree of a trace nested under another actor's starts at it", async () => {
      const res = await asActor().get(`/api/v1/traces/${nested.trace}/tree`);
      expect(res.status).toBe(200);
      expect(res.body.id).toBe(nested.trace);
    });

    test("purging the actor's own keeps another actor's nested trace", async () => {
      const res = await asActor().delete(
        `/api/v1/traces/${mine.trace}/content`
      );
      expect(res.status).toBe(200);
      expect((await traceRow(mine.trace)).contentRedactedAt).not.toBeNull();
      expect((await traceRow(theirChild.trace)).contentRedactedAt).toBeNull();
    });
  });
});
