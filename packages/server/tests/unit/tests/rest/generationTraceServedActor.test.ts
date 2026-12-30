import crypto from 'node:crypto';

import { db } from 'src/db';
import { actorTokenAudience } from 'src/lib/actorIssuer';
import { naturaliEngineTools } from 'src/lib/naturaliEngineTools';

import {
  type AgentToolTurn,
  startAgentToolTurn,
} from '../../fixtures/agentToolTurn';
import {
  answerWith,
  proposeCalls,
  proposeSteps,
  type ScriptedCall,
} from '../../fixtures/scriptedModel';
import { authenticatedTestClient, testClient } from '../../testClient';

const TRACE_FIELDS = ['trace_id', 'parent_trace_id', 'root_trace_id'];
const HELLO = [{ role: 'user', content: '{"reply":"hi"}' }];

type Generated = { id: string; trace_id: string; status: string };

/**
 * The traces a generate request serving an actor may join or nest under
 * (`rest/v1/callerTraceIds.ts`), and the lineage naturali engine passes itself.
 */
describe('Trace ids of a generate request serving an actor', () => {
  let turn: AgentToolTurn;
  let other: AgentToolTurn;
  let agentId: string;
  let childAgentId: string;
  let parentAgentId: string;
  let clientAgentId: string;
  let askChild: string;
  let mixerName: string;
  let clientToolName: string;
  let actorA: string;
  let actorToken: string;
  const traces: Record<string, string> = {};
  const savedKey = process.env.TOOL_ASSERTION_PRIVATE_KEY;

  const asActor = () => {
    return authenticatedTestClient(actorToken);
  };

  const createActor = async (): Promise<string> => {
    const res = await turn
      .api()
      .post('/api/v1/actors')
      .send({ project_id: turn.projectId, name: turn.unique('actor') });
    expect(res.status).toBe(201);
    return res.body.id;
  };

  const mintToken = async (actorId: string): Promise<string> => {
    const policyId = await turn.createPolicy({
      statement: [
        {
          effect: 'Allow',
          action: [
            'agents:*',
            'generations:*',
            'orchestrations:*',
            'tools:*',
            'traces:*',
          ],
        },
      ],
    });
    const res = await turn
      .api()
      .post('/api/v1/actor-tokens')
      .send({
        actor_id: actorId,
        audience: actorTokenAudience(),
        policy_ids: [policyId],
      });
    expect(res.status).toBe(201);
    return res.body.access_token;
  };

  const generate = async (args: {
    client: ReturnType<typeof authenticatedTestClient>;
    agentId?: string;
    body?: Record<string, unknown>;
  }): Promise<Generated> => {
    const res = await args.client
      .post(`/api/v1/agents/${args.agentId ?? agentId}/generate?wait=true`)
      .send({ messages: HELLO, ...args.body });
    expect(res.status).toBe(200);
    return res.body;
  };

  const traceRow = async (publicId: string) => {
    return db.Trace.findOne({
      where: { publicId },
      include: [
        { model: db.Trace, as: 'parentTrace' },
        { model: db.Trace, as: 'rootTrace' },
      ],
    });
  };

  const generationsOf = async (traceId: string) => {
    const trace = await traceRow(traceId);
    return db.Generation.findAll({
      where: { traceId: trace!.id },
      include: [{ model: db.Actor, as: 'startedByActor' }],
    });
  };

  /** The child agent's newest generation, as recorded. */
  const newestChild = async () => {
    const agent = await db.Agent.findOne({ where: { publicId: childAgentId } });
    const row = await db.Generation.findOne({
      where: { agentId: agent!.id },
      order: [['id', 'DESC']],
      include: [
        { model: db.Trace, as: 'trace' },
        { model: db.Actor, as: 'startedByActor' },
      ],
    });
    expect(row).not.toBeNull();
    return {
      actorId: row!.startedByActor?.publicId ?? null,
      trace: (await traceRow(row!.trace.publicId))!,
    };
  };

  const callChild = (extra: Record<string, unknown> = {}): ScriptedCall => {
    return { name: askChild, args: { messages: HELLO, ...extra } };
  };

  beforeAll(async () => {
    process.env.TOOL_ASSERTION_PRIVATE_KEY = crypto
      .generateKeyPairSync('ed25519')
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    turn = await startAgentToolTurn({ prefix: 'gentraceactor' });
    agentId = await turn.createAgent({});
    childAgentId = await turn.createAgent({});
    const ask = await turn.createTool({
      type: 'builtin',
      execute: undefined,
      parameters: undefined,
      actions: ['create-agent-generation'],
      preset_parameters: { agent_id: childAgentId },
    });
    askChild = `${ask.name}_create-agent-generation`;
    const mixer = await turn.createTool();
    mixerName = mixer.name;
    const client = await turn.createTool({
      type: 'client',
      execute: undefined,
    });
    clientToolName = client.name;
    parentAgentId = await turn.createAgent({
      tool_bindings: [{ tool_id: ask.id }, { tool_id: mixer.id }],
    });
    clientAgentId = await turn.createAgent({
      tool_bindings: [{ tool_id: client.id }, { tool_id: ask.id }],
    });

    actorA = await createActor();
    actorToken = await mintToken(actorA);
    const asOther = authenticatedTestClient(
      await mintToken(await createActor())
    );
    traces.theirs = (await generate({ client: asOther })).trace_id;
    traces.nobodys = (await generate({ client: turn.api() })).trace_id;
    traces.mixed = (await generate({ client: asActor() })).trace_id;
    await generate({ client: turn.api(), body: { trace_id: traces.mixed } });
    other = await startAgentToolTurn({ prefix: 'gentraceother' });
    traces.foreign = (
      await generate({
        client: other.api(),
        agentId: await other.createAgent({}),
      })
    ).trace_id;
  });

  afterAll(async () => {
    await turn.close();
    await other.close();
    if (savedKey === undefined) delete process.env.TOOL_ASSERTION_PRIVATE_KEY;
    else process.env.TOOL_ASSERTION_PRIVATE_KEY = savedKey;
  });

  describe.each(TRACE_FIELDS)('%s', (field) => {
    const refused = ['theirs', 'nobodys', 'mixed'];
    // A trace id is unique across projects; a lineage id resolves in the turn's.
    if (field === 'trace_id') refused.push('foreign');

    test.each(refused)(
      'naming a trace of %s is the 404 its read answers, and records nothing',
      async (owner) => {
        const id = traces[owner];
        const read = await asActor().get(`/api/v1/traces/${id}`);
        expect(read.status).toBe(404);
        const before = await db.Generation.count();
        const asked = turn.model.requests.length;

        const modes: [string, Record<string, unknown>][] = [
          ['?wait=true', {}],
          ['', {}],
          ['', { stream: true }],
          ['?wait=true', { max_call_depth: 0 }],
          ['?wait=true', { idempotency_key: `${field}-${owner}` }],
        ];
        for (const [query, extra] of modes) {
          const res = await asActor()
            .post(`/api/v1/agents/${agentId}/generate${query}`)
            .send({ messages: HELLO, [field]: id, ...extra });
          expect(res.status).toBe(404);
          expect(res.body.error.code).toBe(read.body.error.code);
          expect(res.body.error.message).toBe(read.body.error.message);
        }

        expect(await db.Generation.count()).toBe(before);
        expect(turn.model.requests).toHaveLength(asked);
      }
    );

    test("naming the actor's own trace is served", async () => {
      const own = await generate({ client: asActor() });
      const next = await generate({
        client: asActor(),
        body: { [field]: own.trace_id },
      });
      const row = (await traceRow(next.trace_id))!;
      if (field === 'trace_id') {
        expect(next.trace_id).toBe(own.trace_id);
        expect(await generationsOf(own.trace_id)).toHaveLength(2);
      } else {
        const link = field === 'parent_trace_id' ? 'parentTrace' : 'rootTrace';
        expect(row[link]!.publicId).toBe(own.trace_id);
      }
      const read = await asActor().get(`/api/v1/traces/${own.trace_id}`);
      expect(read.status).toBe(200);
    });

    test('naming no existing trace is served', async () => {
      const id = `trace_unknown_${field}`;
      const next = await generate({
        client: asActor(),
        body: { [field]: id },
      });
      const row = (await traceRow(next.trace_id))!;
      expect(next.trace_id === id).toBe(field === 'trace_id');
      expect(row.parentTrace).toBeNull();
      expect(row.rootTrace).toBeNull();
    });

    if (field !== 'trace_id') {
      test("naming another project's trace is served and links nothing", async () => {
        const next = await generate({
          client: asActor(),
          body: { [field]: traces.foreign },
        });
        const row = (await traceRow(next.trace_id))!;
        expect(row.parentTrace).toBeNull();
        expect(row.rootTrace).toBeNull();
      });
    }

    test('a project credential names any trace', async () => {
      const theirs = (
        await generate({
          client: authenticatedTestClient(await mintToken(await createActor())),
        })
      ).trace_id;
      await generate({ client: turn.api(), body: { [field]: theirs } });
    });
  });

  test("a turn the depth guard refuses leaves its trace the actor's own", async () => {
    const own = await generate({ client: asActor() });
    const body = { trace_id: own.trace_id };
    await generate({
      client: asActor(),
      body: { ...body, max_call_depth: 0 },
    });
    await generate({ client: asActor(), body });
    expect(await generationsOf(own.trace_id)).toHaveLength(3);
  });

  test("a keyed retry on the actor's own trace replays its generation", async () => {
    const body = {
      messages: HELLO,
      trace_id: 'trace_keyed_own',
      idempotency_key: 'own-trace-key',
    };
    const path = `/api/v1/agents/${agentId}/generate?wait=true`;
    const first = await asActor().post(path).send(body);
    expect(first.status).toBe(200);
    const again = await asActor().post(path).send(body);
    expect(again.status).toBe(202);
    expect(again.body.generation_id).toBe(first.body.id);
  });

  describe('lineage naturali engine passes itself', () => {
    test("a delegated turn nests under the actor's running trace", async () => {
      const parent = await generate({
        client: asActor(),
        agentId: parentAgentId,
        body: { messages: [proposeCalls([callChild()])] },
      });
      const child = await newestChild();
      expect(child.actorId).toBe(actorA);
      expect(child.trace.parentTrace!.publicId).toBe(parent.trace_id);
      expect(child.trace.rootTrace!.publicId).toBe(parent.trace_id);
    });

    test('a delegated turn runs while its running trace holds an actor-less generation', async () => {
      const traceId = 'trace_mixed_while_running';
      turn.target.reply(`/${mixerName}`, async () => {
        await generate({ client: turn.api(), body: { trace_id: traceId } });
        return { body: { ok: true } };
      });
      const parent = await generate({
        client: asActor(),
        agentId: parentAgentId,
        body: {
          trace_id: traceId,
          messages: [
            proposeSteps([
              [{ name: mixerName, args: { amount: 1 } }],
              [callChild()],
            ]),
          ],
        },
      });
      expect(parent.status).toBe('completed');
      expect(await generationsOf(traceId)).toHaveLength(2);
      const child = await newestChild();
      expect(child.actorId).toBe(actorA);
      expect(child.trace.parentTrace!.publicId).toBe(traceId);
    });

    test("a session turn's delegated agent nests under the turn's trace", async () => {
      const session = await turn
        .api()
        .post('/api/v1/sessions')
        .send({ agent_id: parentAgentId, actor_id: actorA });
      expect(session.status).toBe(201);
      const message = await turn
        .api()
        .post(`/api/v1/sessions/${session.body.id}/messages`)
        .send({ message: proposeCalls([callChild()]).content });
      expect(message.status).toBe(201);
      const res = await turn
        .api()
        .post(`/api/v1/sessions/${session.body.id}/generate?wait=true`)
        .send({});
      expect(res.status).toBe(200);
      const child = await newestChild();
      expect(child.actorId).toBe(actorA);
      expect(child.trace.parentTrace!.publicId).toBe(res.body.trace_id);
    });

    const pausedTurn = async () => {
      const res = await asActor()
        .post(`/api/v1/agents/${clientAgentId}/generate?wait=true`)
        .send({
          messages: [
            proposeSteps([
              [{ name: clientToolName, args: { amount: 1 } }],
              [callChild()],
            ]),
          ],
        });
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('requires_action');
      return {
        id: res.body.id as string,
        traceId: res.body.trace_id as string,
        callId: res.body.required_action.tool_calls[0].id as string,
      };
    };

    test('a turn resumed by tool outputs keeps its trace and delegates under it', async () => {
      const paused = await pausedTurn();
      const res = await asActor()
        .post(
          `/api/v1/agents/${clientAgentId}/generate/${paused.id}/tool-outputs`
        )
        .send({
          tool_outputs: [{ tool_call_id: paused.callId, output: 'yes' }],
        });
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('completed');
      expect(res.body.trace_id).toBe(paused.traceId);
      const child = await newestChild();
      expect(child.actorId).toBe(actorA);
      expect(child.trace.parentTrace!.publicId).toBe(paused.traceId);
    });

    test("a run's nodes nest under its first node's trace and delegate under their own", async () => {
      const node = (id: string, prompt: string) => {
        return { id, type: 'agent', agent_id: parentAgentId, prompt };
      };
      const orchestration = await turn
        .api()
        .post('/api/v1/orchestrations')
        .send({
          project_id: turn.projectId,
          name: turn.unique('orch'),
          nodes: [
            node('first', answerWith('one').content),
            node('second', proposeCalls([callChild()]).content),
          ],
          edges: [{ from: 'first', to: 'second' }],
        });
      expect(orchestration.status).toBe(201);
      const run = await asActor()
        .post('/api/v1/orchestration-runs')
        .send({ orchestration_id: orchestration.body.id, wait: true });
      expect(run.status).toBe(201);
      expect(run.body.status).toBe('completed');

      const child = await newestChild();
      expect(child.actorId).toBe(actorA);
      const second = await traceRow(child.trace.parentTrace!.publicId);
      const [secondNode] = await generationsOf(second!.publicId);
      expect(secondNode.nodeId).toBe('second');
      expect(second!.parentTrace!.publicId).toBe(run.body.trace_id);
    });
  });

  test('a builtin or MCP call carries no trace id of its arguments', async () => {
    const def = naturaliEngineTools.find((tool) => {
      return tool.name === 'create-agent-generation';
    })!;
    const named = Object.fromEntries(
      TRACE_FIELDS.flatMap((field) => {
        const camel = field.replace(/_(\w)/g, (_match, letter: string) => {
          return letter.toUpperCase();
        });
        return [
          [field, traces.theirs],
          [camel, traces.theirs],
        ];
      })
    );
    expect(def.body!({ messages: HELLO, ...named })).toEqual({
      messages: HELLO,
    });

    const parent = await generate({
      client: asActor(),
      agentId: parentAgentId,
      body: { messages: [proposeCalls([callChild(named)])] },
    });
    const child = await newestChild();
    expect(child.trace.publicId).not.toBe(traces.theirs);
    expect(child.trace.parentTrace!.publicId).toBe(parent.trace_id);
    expect(await generationsOf(traces.theirs)).toHaveLength(1);
  });

  test('401 without a credential', async () => {
    const res = await testClient
      .post(`/api/v1/agents/${agentId}/generate`)
      .send({ messages: HELLO, trace_id: traces.theirs });
    expect(res.status).toBe(401);
  });
});
