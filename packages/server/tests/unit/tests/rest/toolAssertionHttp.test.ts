import crypto from 'node:crypto';

import {
  type AgentToolTurn,
  startAgentToolTurn,
} from '../../fixtures/agentToolTurn';
import {
  type RecordedRequest,
  startToolTarget,
} from '../../fixtures/scriptedModel';
import { authenticatedTestClient, testClient } from '../../testClient';

/**
 * `execute.auth` `tool_assertion`: an `http` tool's request carries the
 * assertion an `mcp` tool's does, checked here as its receiver would.
 */

const HEADER = 'x-naturali-engine-tool-assertion';
const AUTH = { type: 'tool_assertion' };

const claimsOf = async (request: RecordedRequest) => {
  const token = request.headers[HEADER];
  if (typeof token !== 'string') throw new Error('no assertion was sent');
  const { body } = await testClient.get(
    '/.well-known/tool-assertion-jwks.json'
  );
  const [header, payload, signature] = token.split('.');
  const valid = crypto.verify(
    null,
    Buffer.from(`${header}.${payload}`),
    crypto.createPublicKey({ key: body.keys[0], format: 'jwk' }),
    Buffer.from(signature, 'base64url')
  );
  expect(valid).toBe(true);
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf-8'));
};

const sha256 = (raw: string): string => {
  return crypto.createHash('sha256').update(raw).digest('base64url');
};

describe('http tool execute.auth tool_assertion', () => {
  let turn: AgentToolTurn;
  const savedKey = process.env.TOOL_ASSERTION_PRIVATE_KEY;
  const privateKeyPem = crypto
    .generateKeyPairSync('ed25519')
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString();

  const httpTool = async (execute: Record<string, unknown> = {}) => {
    const path = `/${turn.unique('http')}`;
    turn.target.reply(path, { body: { ok: true } });
    const url = `${turn.target.baseUrl}${path}`;
    const created = await turn.createTool({
      execute: { url, method: 'POST', auth: AUTH, ...execute },
    });
    return { ...created, path, url };
  };

  const call = (toolId: string, body: Record<string, unknown> = {}) => {
    return authenticatedTestClient(turn.adminToken)
      .post(`/api/v1/tools/${toolId}/call`)
      .send({ input: { amount: 5 }, ...body });
  };

  beforeAll(async () => {
    turn = await startAgentToolTurn({ prefix: 'httpassertion' });
  });

  beforeEach(() => {
    process.env.TOOL_ASSERTION_PRIVATE_KEY = privateKeyPem;
    turn.target.reset();
  });

  afterAll(async () => {
    if (savedKey === undefined) delete process.env.TOOL_ASSERTION_PRIVATE_KEY;
    else process.env.TOOL_ASSERTION_PRIVATE_KEY = savedKey;
    await turn.close();
  });

  describe('POST /api/v1/tools', () => {
    test('refuses it with a multipart body, whose bytes are not known when signing', async () => {
      const res = await authenticatedTestClient(turn.adminToken)
        .post('/api/v1/tools')
        .send({
          project_id: turn.projectId,
          name: turn.unique('multipart'),
          type: 'http',
          execute: {
            url: turn.target.baseUrl,
            body_mode: 'multipart',
            auth: AUTH,
          },
        });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });
  });

  describe('POST /api/v1/tools/:tool_id/call', () => {
    test('signs the bytes that arrived, naming the tool, its project and the target', async () => {
      const tool = await httpTool();

      const res = await call(tool.id);

      expect(res.status).toBe(200);
      const [request] = turn.target.requestsAt(tool.path);
      expect(await claimsOf(request)).toEqual({
        iss: expect.any(String),
        aud: tool.url,
        iat: expect.any(Number),
        exp: expect.any(Number),
        jti: expect.any(String),
        tool_id: tool.id,
        project_id: turn.projectId,
        ath: expect.any(String),
        body_sha256: sha256(request.raw),
      });
    });

    test('a request with no body signs the empty body and leaves the query out of the audience', async () => {
      const tool = await httpTool({ method: 'GET' });

      await call(tool.id);

      const [request] = turn.target.requestsAt(tool.path);
      expect(request.url).toContain('amount=5');
      const claims = await claimsOf(request);
      expect(claims.aud).toBe(tool.url);
      expect(claims.body_sha256).toBe(sha256(''));
    });

    test('a header the tool wrote under its name, in any casing, is replaced', async () => {
      const tool = await httpTool({
        headers: { 'x-NATURALI-ENGINE-tool-assertion': 'forged' },
      });

      await call(tool.id);

      const [request] = turn.target.requestsAt(tool.path);
      expect((await claimsOf(request)).tool_id).toBe(tool.id);
    });

    test('a caller-supplied identity key never reaches the claims', async () => {
      const tool = await httpTool();

      await call(tool.id, { tool_context: { session_id: 'sess_forged' } });

      const [request] = turn.target.requestsAt(tool.path);
      expect((await claimsOf(request)).session_id).toBeUndefined();
    });

    test('a redirect to another origin does not carry it', async () => {
      const elsewhere = await startToolTarget();
      try {
        elsewhere.reply('/moved', { body: { ok: true } });
        const tool = await httpTool();
        turn.target.reply(tool.path, {
          status: 307,
          headers: { Location: `${elsewhere.baseUrl}/moved` },
        });

        await call(tool.id);

        const [redirected] = elsewhere.requestsAt('/moved');
        expect(redirected).toBeDefined();
        expect(redirected.headers[HEADER]).toBeUndefined();
      } finally {
        await elsewhere.close();
      }
    });

    test('fails and sends nothing when the deployment has no signing key', async () => {
      const tool = await httpTool();
      delete process.env.TOOL_ASSERTION_PRIVATE_KEY;

      const res = await call(tool.id);

      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('TOOL_AUTH_FAILED');
      expect(res.body.error.meta.reason).toBe('tool_assertion_not_configured');
      expect(turn.target.requestsAt(tool.path)).toHaveLength(0);
    });
  });

  describe('POST /api/v1/agents/:agent_id/generate', () => {
    test("a turn's call names the agent and the generation", async () => {
      const tool = await httpTool();
      const agentId = await turn.createAgent({
        tool_bindings: [{ tool_id: tool.id }],
      });

      const generation = await turn.generate({
        agentId,
        calls: [{ name: tool.name, args: { amount: 5 } }],
      });

      const [request] = turn.target.requestsAt(tool.path);
      expect(await claimsOf(request)).toMatchObject({
        tool_id: tool.id,
        agent_id: agentId,
        generation_id: generation.id,
      });
    });
  });
});
