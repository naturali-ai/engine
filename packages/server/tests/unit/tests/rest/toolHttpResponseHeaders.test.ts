import { db } from 'src/db';

import {
  type AgentToolTurn,
  startAgentToolTurn,
} from '../../fixtures/agentToolTurn';

// `execute.response_headers`: the target's headers an http tool keeps beside
// its body, the same whether a direct call, an agent turn or a pipeline step
// dispatches it.

describe('execute.response_headers', () => {
  let turn: AgentToolTurn;

  beforeAll(async () => {
    turn = await startAgentToolTurn({ prefix: 'httpheaders' });
  });

  beforeEach(() => {
    turn.target.reset();
  });

  afterAll(async () => {
    await turn.close();
  });

  const RATE_LIMIT_HEADERS = {
    'X-Rate-Limit-Limit': '900',
    'X-Rate-Limit-Remaining': '899',
    'X-Rate-Limit-Reset': '1767225600',
    'X-Request-Id': 'req_1',
  };

  const httpTool = async (execute: Record<string, unknown>) => {
    const name = turn.unique('http');
    const tool = await turn.createTool({
      name,
      parameters: { type: 'object', properties: {} },
      execute: {
        url: `${turn.target.baseUrl}/${name}`,
        method: 'GET',
        ...execute,
      },
    });
    return { ...tool, path: `/${name}` };
  };

  const create = (execute: Record<string, unknown>) => {
    return turn
      .api()
      .post('/api/v1/tools')
      .send({
        project_id: turn.projectId,
        name: turn.unique('bad'),
        type: 'http',
        parameters: { type: 'object', properties: {} },
        execute: {
          url: `${turn.target.baseUrl}/never`,
          ...execute,
        },
      });
  };

  const call = (toolId: string) => {
    return turn.api().post(`/api/v1/tools/${toolId}/call`).send({});
  };

  test('a tool declaring none answers its body alone', async () => {
    const tool = await httpTool({});
    turn.target.reply(tool.path, {
      body: { data: [1] },
      headers: RATE_LIMIT_HEADERS,
    });

    const res = await call(tool.id);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: [1] });
  });

  test('only the declared headers are returned, matched case-insensitively', async () => {
    const tool = await httpTool({
      response_headers: ['x-rate-limit-limit', 'X-RATE-LIMIT-REMAINING'],
    });
    turn.target.reply(tool.path, {
      body: { data: [1] },
      headers: RATE_LIMIT_HEADERS,
    });

    const res = await call(tool.id);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      body: { data: [1] },
      headers: {
        'x-rate-limit-limit': '900',
        'x-rate-limit-remaining': '899',
      },
    });
  });

  test('a declared header the target does not send is absent', async () => {
    const tool = await httpTool({ response_headers: ['etag'] });
    turn.target.reply(tool.path, { body: { ok: true } });

    const res = await call(tool.id);

    expect(res.body).toEqual({ body: { ok: true }, headers: {} });
  });

  test('a base64 body keeps its file shape under body', async () => {
    const tool = await httpTool({
      response_mode: 'base64',
      response_headers: ['x-rate-limit-remaining'],
    });
    turn.target.reply(tool.path, {
      raw: Buffer.from('PNG'),
      contentType: 'image/png',
      headers: RATE_LIMIT_HEADERS,
    });

    const res = await call(tool.id);

    expect(res.body).toEqual({
      body: {
        content_type: 'image/png',
        data_base64: Buffer.from('PNG').toString('base64'),
      },
      headers: { 'x-rate-limit-remaining': '899' },
    });
  });

  test('a stored credential-bearing name is never returned', async () => {
    const tool = await httpTool({ response_headers: ['etag'] });
    // The API refuses declaring one, so the stored row is planted.
    await db.Tool.update(
      {
        execute: {
          url: `${turn.target.baseUrl}${tool.path}`,
          method: 'GET',
          response_headers: ['Set-Cookie', 'WWW-Authenticate', 'etag'],
        },
      },
      { where: { publicId: tool.id } }
    );
    turn.target.reply(tool.path, {
      body: { ok: true },
      headers: {
        'Set-Cookie': 'session=1',
        'WWW-Authenticate': 'Bearer',
        ETag: '"v1"',
      },
    });

    const res = await call(tool.id);

    expect(res.body).toEqual({ body: { ok: true }, headers: { etag: '"v1"' } });
  });

  test('reads back as written', async () => {
    const tool = await httpTool({ response_headers: ['ETag'] });

    const res = await turn.api().get(`/api/v1/tools/${tool.id}`);

    expect(res.body.execute.response_headers).toEqual(['ETag']);
  });

  test.each([
    'Set-Cookie',
    'set-cookie2',
    'Authorization',
    'Proxy-Authenticate',
    'WWW-Authenticate',
    'Authentication-Info',
    'X-Api-Key',
    'X-Session-Token',
  ])('declaring %s is 400 on create', async (name) => {
    const res = await create({ response_headers: [name] });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    expect(res.body.error.message).toContain(name);
  });

  test.each([
    ['a non-array', 'etag'],
    ['an empty name', ['']],
    ['a name that is no header token', ['x rate']],
  ])('%s is 400 on create', async (_case, value) => {
    const res = await create({ response_headers: value });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    expect(res.body.error.message).toContain('response_headers');
  });

  test('an agent turn sees the declared headers beside the body', async () => {
    const tool = await httpTool({
      response_headers: ['x-rate-limit-remaining'],
    });
    turn.target.reply(tool.path, {
      body: { data: [1] },
      headers: RATE_LIMIT_HEADERS,
    });
    const agentId = await turn.createAgent({
      tool_bindings: [{ tool_id: tool.id }],
    });

    const generation = await turn.startTurn({
      agentId,
      calls: [{ name: tool.name, args: {} }],
    });

    const transcript = await turn
      .api()
      .get(`/api/v1/generations/${generation.id}/transcript`);
    expect(transcript.body.steps[0].tool_results[0].result).toEqual({
      body: { data: [1] },
      headers: { 'x-rate-limit-remaining': '899' },
    });
  });

  test('a pipeline step reads a declared header off an earlier step', async () => {
    const read = await httpTool({
      response_headers: ['x-rate-limit-remaining'],
    });
    turn.target.reply(read.path, {
      body: { data: [1] },
      headers: RATE_LIMIT_HEADERS,
    });
    const report = await httpTool({ method: 'POST' });
    const pipeline = await turn.createTool({
      name: turn.unique('pipeline'),
      type: 'pipeline',
      parameters: { type: 'object', properties: {} },
      execute: undefined,
      pipeline: {
        steps: [
          { id: 'read', tool_id: read.id, input: {} },
          {
            id: 'report',
            tool_id: report.id,
            input: { headroom: { var: 'steps.read.headers' } },
          },
        ],
      },
    });

    expect((await call(pipeline.id)).status).toBe(200);

    expect(turn.target.bodiesAt(report.path)[0]).toEqual({
      headroom: { 'x-rate-limit-remaining': '899' },
    });
  });
});
