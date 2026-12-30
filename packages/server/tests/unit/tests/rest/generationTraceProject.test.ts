import { db } from 'src/db';

import {
  type AgentToolTurn,
  startAgentToolTurn,
} from '../../fixtures/agentToolTurn';
import { authenticatedTestClient } from '../../testClient';

const HELLO = [{ role: 'user', content: '{"reply":"hi"}' }];
const LINKS = { parent_trace_id: 'parentTrace', root_trace_id: 'rootTrace' };

type Generated = { id: string; trace_id: string; status: string };

/** The traces a generate request joins or nests under are its project's. */
describe("Trace ids of a generate request naming another project's trace", () => {
  let turn: AgentToolTurn;
  let agentId: string;
  let keyClient: () => ReturnType<typeof authenticatedTestClient>;
  let foreignTraceId: string;

  const generate = async (body: Record<string, unknown> = {}) => {
    const res = await keyClient()
      .post(`/api/v1/agents/${agentId}/generate?wait=true`)
      .send({ messages: HELLO, ...body });
    expect(res.status).toBe(200);
    return res.body as Generated;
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

  beforeAll(async () => {
    turn = await startAgentToolTurn({ prefix: 'gentraceproject' });
    agentId = await turn.createAgent({});

    const other = await turn
      .api()
      .post('/api/v1/projects')
      .send({ name: turn.unique('other-project') });
    expect(other.status).toBe(201);
    const provider = await turn
      .api()
      .post('/api/v1/ai-providers')
      .send({
        project_id: other.body.id,
        name: turn.unique('other-provider'),
        provider: 'ollama',
        default_model: 'stub-model',
        base_url: turn.model.baseUrl,
      });
    expect(provider.status).toBe(201);
    const otherAgent = await turn
      .api()
      .post('/api/v1/agents')
      .send({
        project_id: other.body.id,
        ai_provider_id: provider.body.id,
        name: turn.unique('other-agent'),
      });
    expect(otherAgent.status).toBe(201);
    const foreign = await turn
      .api()
      .post(`/api/v1/agents/${otherAgent.body.id}/generate?wait=true`)
      .send({ messages: HELLO });
    expect(foreign.status).toBe(200);
    foreignTraceId = foreign.body.trace_id;

    const policyId = await turn.createPolicy({
      statement: [
        {
          effect: 'Allow',
          action: ['agents:*', 'generations:*', 'traces:*'],
        },
      ],
    });
    const key = await turn
      .api()
      .post('/api/v1/api-keys')
      .send({
        name: turn.unique('key'),
        project_id: turn.projectId,
        policy_ids: [policyId],
      });
    expect(key.status).toBe(201);
    keyClient = () => {
      return authenticatedTestClient(key.body.key as string);
    };
  });

  afterAll(async () => {
    await turn.close();
  });

  describe('trace_id', () => {
    test('is the 404 its read answers, and runs and records nothing', async () => {
      const read = await keyClient().get(`/api/v1/traces/${foreignTraceId}`);
      expect(read.status).toBe(404);
      const before = await db.Generation.count();
      const asked = turn.model.requests.length;

      const modes: [string, Record<string, unknown>][] = [
        ['?wait=true', {}],
        ['', {}],
        ['', { stream: true }],
        ['?wait=true', { max_call_depth: 0 }],
        ['?wait=true', { idempotency_key: 'foreign-trace' }],
      ];
      for (const [query, extra] of modes) {
        const res = await keyClient()
          .post(`/api/v1/agents/${agentId}/generate${query}`)
          .send({ messages: HELLO, trace_id: foreignTraceId, ...extra });
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe(read.body.error.code);
        expect(res.body.error.message).toBe(read.body.error.message);
      }

      expect(await db.Generation.count()).toBe(before);
      expect(turn.model.requests).toHaveLength(asked);
      const trace = (await traceRow(foreignTraceId))!;
      expect(trace.stepCount).toBe(1);
    });

    test("naming the project's own trace joins it", async () => {
      const own = await generate();
      const next = await generate({ trace_id: own.trace_id });
      expect(next.trace_id).toBe(own.trace_id);
    });
  });

  describe.each(Object.entries(LINKS))('%s', (field, link) => {
    test('is answered as an id naming no trace: served, linking nothing', async () => {
      for (const id of [foreignTraceId, `trace_unknown_${field}`]) {
        const next = await generate({ [field]: id });
        const row = (await traceRow(next.trace_id))!;
        expect(row.parentTrace).toBeNull();
        expect(row.rootTrace).toBeNull();
      }
    });

    test("naming the project's own trace links it", async () => {
      const own = await generate();
      const next = await generate({ [field]: own.trace_id });
      const row = (await traceRow(next.trace_id))!;
      expect(row[link as 'parentTrace' | 'rootTrace']!.publicId).toBe(
        own.trace_id
      );
    });
  });
});
