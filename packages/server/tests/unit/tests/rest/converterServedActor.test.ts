import fs from 'node:fs';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { setupProjectWithUsers, testGrant } from '../../fixtures/bootstrap';
import { storageDir } from '../../setupTests';
import { authenticatedTestClient } from '../../testClient';

/**
 * An ingest naming `actor_id` with no session serves that actor: its `tool`
 * converter is told so, and the converter's guardrail context tool spends as
 * that actor too.
 */

type Received = { path: string; headers: IncomingMessage['headers'] };

describe('Converter tool of an ingest serving an actor', () => {
  let server: Server;
  let baseUrl: string;
  let adminToken: string;
  let projectId: string;
  let contextToolId: string;
  const received: Received[] = [];

  const asAdmin = () => {
    return authenticatedTestClient(adminToken);
  };

  const startServer = async (): Promise<string> => {
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      req.resume();
      req.on('end', () => {
        received.push({ path: req.url ?? '', headers: req.headers });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify(
            req.url === '/context' ? { tier: 'trusted' } : 'converted text'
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

  const createActor = async (): Promise<string> => {
    const res = await asAdmin()
      .post('/api/v1/actors')
      .send({ project_id: projectId, name: `conv-actor-${Math.random()}` });
    expect(res.status).toBe(201);
    return res.body.id;
  };

  const ingest = async (body: Record<string, unknown>) => {
    const upload = await asAdmin()
      .post('/api/v1/files/upload')
      .attach('file', Buffer.from(`scan ${Math.random()}`), {
        filename: `scan-${Math.random()}.tiff`,
        contentType: 'image/tiff',
      })
      .field('project_id', projectId);
    expect(upload.status).toBe(201);
    return asAdmin()
      .post('/api/v1/documents/ingest?wait=true')
      .send({ project_id: projectId, file_id: upload.body.id, ...body });
  };

  const actorHeader = (path: string): unknown => {
    const request = received.find((entry) => {
      return entry.path === path;
    });
    expect(request).toBeDefined();
    return request?.headers['x-naturali-engine-context-actor_id'];
  };

  const contextToolSpendOf = async (actorId: string): Promise<number> => {
    const res = await asAdmin().get(
      `/api/v1/usage/events?meter_type=tool_execution&tool_id=${contextToolId}&actor_id=${actorId}`
    );
    expect(res.status).toBe(200);
    return res.body.data.length;
  };

  beforeAll(async () => {
    baseUrl = await startServer();
    const setup = await setupProjectWithUsers({
      prefix: 'convactor',
      policyActions: [],
      createNoPermUser: false,
    });
    adminToken = setup.adminToken;
    projectId = setup.projectId;

    const tool = async (body: Record<string, unknown>): Promise<string> => {
      const res = await asAdmin()
        .post('/api/v1/tools')
        .send({ project_id: projectId, type: 'http', ...body });
      expect(res.status).toBe(201);
      return res.body.id;
    };
    contextToolId = await tool({
      name: 'conv-context',
      execute: { url: `${baseUrl}/context`, method: 'POST' },
    });
    const guardrail = await asAdmin()
      .post('/api/v1/guardrails')
      .send({
        project_id: projectId,
        name: 'conv-trusted',
        document: {
          class: 'guard',
          guard: { '==': [{ var: 'context.tier' }, 'trusted'] },
        },
        context_tool_id: contextToolId,
      });
    expect(guardrail.status).toBe(201);
    const converterId = await tool({
      name: 'conv-converter',
      execute: { url: `${baseUrl}/convert`, method: 'POST' },
      guardrail_ids: [guardrail.body.id],
    });
    const rule = await asAdmin()
      .post('/api/v1/ingestion-rules')
      .send({
        policy_ids: await testGrant({ token: adminToken }),
        project_id: projectId,
        content_type_glob: 'image/*',
        tool_id: converterId,
        chunk_strategy: 'whole',
      });
    expect(rule.status).toBe(201);
  });

  afterEach(() => {
    received.length = 0;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => {
        return resolve();
      });
    });
    fs.rmSync(storageDir, { recursive: true, force: true });
  });

  test('the converter is told the actor it serves', async () => {
    const actorId = await createActor();

    const res = await ingest({ actor_id: actorId });

    expect(res.status).toBe(201);
    expect(res.body.status).toBe('ready');
    expect(actorHeader('/convert')).toBe(actorId);
  });

  test("the converter's guardrail context tool spends as the actor", async () => {
    const actorId = await createActor();

    const res = await ingest({ actor_id: actorId });

    expect(res.status).toBe(201);
    expect(actorHeader('/context')).toBe(actorId);
    expect(await contextToolSpendOf(actorId)).toBe(1);
  });

  test('an ingest naming no actor tells no actor', async () => {
    const res = await ingest({});

    expect(res.status).toBe(201);
    expect(actorHeader('/convert')).toBeUndefined();
    expect(actorHeader('/context')).toBeUndefined();
  });
});
