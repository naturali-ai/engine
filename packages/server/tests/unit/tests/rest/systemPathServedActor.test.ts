import crypto from 'node:crypto';

import { Op } from '@ttoss/postgresdb';
import { db } from 'src/db';
import { actorTokenAudience } from 'src/lib/actorIssuer';
import { type SystemModule, systemPath } from 'src/lib/filePaths';
import { listFiles, upsertFileByPath } from 'src/lib/files';

import { joinActors } from '../../fixtures/actorUnions';
import { setupProjectWithUsers, testGrant } from '../../fixtures/bootstrap';
import {
  createTurnScript,
  requestsOfTurn,
  startChatCompletionStub,
  toolResultsOf,
} from '../../fixtures/chatCompletionStub';
import { createPlaybookCase } from '../../fixtures/playbookCase';
import { authenticatedTestClient } from '../../testClient';

const SYSTEM_CONVERSATIONS = '/.system/conversations/';

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

/** Every by-id route of a document, as `[method, suffix, body]`. */
const DOCUMENT_ROUTES: [Method, string, object?][] = [
  ['get', ''],
  ['get', '/status'],
  ['get', '/tags'],
  ['put', '/tags', { k: 'v' }],
  ['patch', '/tags', { k: 'v' }],
  ['get', '/versions'],
  ['get', '/versions/1'],
  ['post', '/versions/1/restore', {}],
  ['post', '/withdraw', {}],
  ['get', '/relations'],
  ['post', '/ingest', {}],
  ['patch', '', { title: 'taken' }],
  ['delete', ''],
];

/** Every by-id route of a file. */
const FILE_ROUTES: [Method, string, object?][] = [
  ['get', ''],
  ['get', '/download'],
  ['get', '/download/base64'],
  ['get', '/tags'],
  ['put', '/tags', { k: 'v' }],
  ['patch', '/tags', { k: 'v' }],
  ['patch', '/metadata', { metadata: {} }],
  ['delete', ''],
];

type Turn = { documentId: string; fileId: string; marker: string };

const script = createTurnScript();
const stubPromise = startChatCompletionStub({ reply: script.reply });

/**
 * What the engine writes under `/.system/` for an actor is reached, by a
 * request serving one, only when it is that actor's (`lib/systemPathOwner.ts`).
 */
describe('Engine-written content a request serving an actor reaches', () => {
  let adminToken: string;
  let projectId: string;
  let projectDbId: number;
  let policyId: string;
  let providerId: string;
  let agentId: string;
  let toolName: string;
  let actorA: string;
  let actorB: string;
  let tokenA: string;
  let mine: Turn[];
  let theirs: Turn;
  let nobodys: Turn;
  /** A document of the project, filed at `/kb/`. */
  let projectDocument: string;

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

  /** One message of a conversation of `actorId`, or of nobody. */
  const messageOf = async (actorId?: string): Promise<Turn> => {
    const conversation = await create('conversations', {
      retrieval: 'embed',
      ...(actorId ? { actor_id: actorId } : {}),
    });
    const marker = `said-${crypto.randomUUID()}`;
    const res = await asAdmin()
      .post(`/api/v1/conversations/${conversation}/messages`)
      .send({ role: 'user', message: marker });
    expect(res.status).toBe(201);
    const documentId = res.body.document_id as string;
    const read = await asAdmin().get(`/api/v1/documents/${documentId}`);
    expect(read.status).toBe(200);
    return { documentId, fileId: read.body.file_id, marker };
  };

  const systemFile = async (args: {
    module: SystemModule;
    leaf: string;
  }): Promise<string> => {
    const file = await upsertFileByPath({
      projectId: projectDbId,
      projectPublicId: projectId,
      path: systemPath(args),
      fileBuffer: Buffer.from('{"system":true}'),
      contentType: 'application/json',
    });
    return file.id;
  };

  const send = (args: {
    token: string;
    route: [Method, string, object?];
    base: string;
  }) => {
    const [method, suffix, body] = args.route;
    const request = authenticatedTestClient(args.token)[method](
      `/api/v1/${args.base}${suffix}`
    );
    return body ? request.send(body) : request;
  };

  const idsAt = async (args: { token: string; path: string }) => {
    const res = await authenticatedTestClient(args.token).get(
      `/api/v1/${args.path}`
    );
    expect(res.status).toBe(200);
    return (res.body.data as { id: string }[]).map((row) => {
      return row.id;
    });
  };

  const search = async (args: { token: string; body: object }) => {
    const res = await authenticatedTestClient(args.token)
      .post('/api/v1/knowledge/search')
      .send({ project_id: projectId, limit: 100, ...args.body });
    expect(res.status).toBe(200);
    return (res.body.results as { document_id?: string }[]).map((result) => {
      return result.document_id;
    });
  };

  beforeAll(async () => {
    process.env.TOOL_ASSERTION_PRIVATE_KEY = crypto
      .generateKeyPairSync('ed25519')
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    const setup = await setupProjectWithUsers({
      prefix: 'syspathserved',
      policyActions: [],
    });
    adminToken = setup.adminToken;
    projectId = setup.projectId;
    const project = await db.Project.findOne({
      where: { publicId: projectId },
      rejectOnEmpty: true,
    });
    projectDbId = project.id as number;
    policyId = await create('policies', {
      document: { statement: [{ effect: 'Allow', action: ['*'] }] },
    });
    providerId = await create('ai-providers', {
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
        'get-document',
        'list-documents',
        'list-files',
        'search-knowledge',
      ],
    });
    agentId = await create('agents', {
      ai_provider_id: providerId,
      name: 'reader',
      max_steps: 3,
      tool_bindings: [{ tool_id: toolId }],
    });
    projectDocument = await create('documents', {
      content: 'kb-content',
      path: '/kb/a.txt',
    });
    actorA = await create('actors', { name: 'A' });
    actorB = await create('actors', { name: 'B' });
    tokenA = await tokenOf(actorA);

    // Interleaved, so a page cut before the narrowing would come up short.
    mine = [await messageOf(actorA)];
    theirs = await messageOf(actorB);
    mine.push(await messageOf(actorA));
    nobodys = await messageOf();
    mine.push(await messageOf(actorA));
  });

  afterAll(async () => {
    await (await stubPromise).close();
  });

  const minesDocuments = () => {
    return mine.map((turn) => {
      return turn.documentId;
    });
  };

  const minesFiles = () => {
    return mine.map((turn) => {
      return turn.fileId;
    });
  };

  describe('documents', () => {
    test.each(DOCUMENT_ROUTES)(
      '%s %s of a message of another actor, or of none, is 404',
      async (...route) => {
        for (const turn of [await messageOf(actorB), await messageOf()]) {
          const res = await send({
            token: tokenA,
            route,
            base: `documents/${turn.documentId}`,
          });
          expect(res.status).toBe(404);
          expect(res.body.error.code).toBe('RESOURCE_NOT_FOUND');
        }
      }
    );

    test("the actor's own message and a project document stay readable", async () => {
      for (const id of [mine[0].documentId, projectDocument]) {
        const res = await authenticatedTestClient(tokenA).get(
          `/api/v1/documents/${id}`
        );
        expect(res.status).toBe(200);
      }
    });

    test('a request serving no actor reads any', async () => {
      for (const { documentId } of [mine[0], theirs, nobodys]) {
        const res = await asAdmin().get(`/api/v1/documents/${documentId}`);
        expect(res.status).toBe(200);
      }
    });

    test("a listing under the reserved root holds the actor's own", async () => {
      const path = `documents?path_prefix=${SYSTEM_CONVERSATIONS}`;
      expect(await idsAt({ token: tokenA, path: `${path}&limit=100` })).toEqual(
        minesDocuments()
      );
      expect(await idsAt({ token: tokenA, path: `${path}&limit=2` })).toEqual(
        minesDocuments().slice(0, 2)
      );
      expect(
        await idsAt({
          token: adminToken,
          path: `${path}&limit=100&project_id=${projectId}`,
        })
      ).toEqual(
        expect.arrayContaining([
          ...minesDocuments(),
          theirs.documentId,
          nobodys.documentId,
        ])
      );
    });

    test("a listing of the whole tree holds the project's and the actor's own", async () => {
      const ids = await idsAt({
        token: tokenA,
        path: 'documents?path_prefix=/&limit=100',
      });
      expect(ids.sort()).toEqual([projectDocument, ...minesDocuments()].sort());
    });

    test("an export under the reserved root holds the actor's own", async () => {
      const res = await authenticatedTestClient(tokenA).get(
        `/api/v1/documents/export?project_id=${projectId}&path_prefix=${SYSTEM_CONVERSATIONS}`
      );
      expect(res.status).toBe(200);
      const ids = (res.text ?? String(res.body))
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          return JSON.parse(line).id;
        });
      expect(ids).toEqual(minesDocuments());
    });

    test('moving a document under the reserved root is refused', async () => {
      const id = await create('documents', { content: 'x', path: '/mv/a.txt' });
      const res = await authenticatedTestClient(tokenA)
        .patch(`/api/v1/documents/${id}`)
        .send({ path: `${SYSTEM_CONVERSATIONS}conv_x/a.txt` });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('RESERVED_PATH');
    });

    test("ingesting another actor's message file finds no file", async () => {
      for (const fileId of [theirs.fileId, nobodys.fileId, 'file_none']) {
        const res = await authenticatedTestClient(tokenA)
          .post('/api/v1/documents/ingest?wait=true')
          .send({ project_id: projectId, file_id: fileId, path_prefix: '/in' });
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('FILE_NOT_FOUND');
      }
    });
  });

  describe('relations', () => {
    let asserting: string;

    beforeAll(async () => {
      asserting = await create('documents', { content: 'r', path: '/r/a.txt' });
      for (const target of [theirs.documentId, mine[0].documentId]) {
        const res = await asAdmin()
          .post(`/api/v1/documents/${asserting}/relations`)
          .send({ type: 'cites', to_document_id: target });
        expect(res.status).toBe(201);
      }
    });

    test("a target of another actor's is not found", async () => {
      const res = await authenticatedTestClient(tokenA)
        .post(`/api/v1/documents/${asserting}/relations`)
        .send({ type: 'supersedes', to_document_id: theirs.documentId });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('RESOURCE_NOT_FOUND');
    });

    test("the edges to another actor's are left out", async () => {
      const targets = async (token: string) => {
        const res = await authenticatedTestClient(token).get(
          `/api/v1/documents/${asserting}/relations`
        );
        expect(res.status).toBe(200);
        return res.body.data.map((edge: { to_document_id: string }) => {
          return edge.to_document_id;
        });
      };
      expect(await targets(tokenA)).toEqual([mine[0].documentId]);
      expect(await targets(adminToken)).toHaveLength(2);
    });

    test("the neighbours of another actor's document are not found", async () => {
      const path = `/api/v1/documents?related_to=${theirs.documentId}`;
      const res = await authenticatedTestClient(tokenA).get(path);
      expect(res.status).toBe(404);
      expect((await asAdmin().get(path)).status).toBe(200);
    });
  });

  describe('files', () => {
    test.each(FILE_ROUTES)(
      '%s %s of a message file of another actor, or of none, is 404',
      async (...route) => {
        for (const turn of [await messageOf(actorB), await messageOf()]) {
          const res = await send({
            token: tokenA,
            route,
            base: `files/${turn.fileId}`,
          });
          expect(res.status).toBe(404);
          expect(res.body.error.code).toBe('RESOURCE_NOT_FOUND');
        }
      }
    );

    test("the actor's own stays readable", async () => {
      const res = await authenticatedTestClient(tokenA).get(
        `/api/v1/files/${mine[0].fileId}/download/base64`
      );
      expect(res.status).toBe(200);
      expect(Buffer.from(res.body.content, 'base64').toString()).toBe(
        mine[0].marker
      );
    });

    test("a listing under the reserved root holds the actor's own", async () => {
      const path = `files?path_prefix=${SYSTEM_CONVERSATIONS}`;
      expect(await idsAt({ token: tokenA, path: `${path}&limit=100` })).toEqual(
        minesFiles()
      );
      expect(await idsAt({ token: tokenA, path: `${path}&limit=2` })).toEqual(
        minesFiles().slice(0, 2)
      );
    });

    test('a policy of alternatives lifts no other clause of a listing', async () => {
      const policyWhere = {
        [Op.or]: [{ path: '/kb/a.txt' }, { publicId: theirs.fileId }],
      };
      const paths = async (pathPrefix?: string) => {
        const page = await listFiles({
          projectIds: [projectDbId],
          policyWhere,
          pathPrefix,
          reader: 'any',
        });
        return page.data.map((file) => {
          return file.path;
        });
      };
      expect(await paths()).toEqual(['/kb/a.txt']);
      expect(await paths('/.system')).toHaveLength(1);
    });

    test('an upload or an upload URL under the reserved root is refused', async () => {
      const prefix = `${SYSTEM_CONVERSATIONS}conv_x`;
      for (const [path, body] of [
        ['files', {}],
        ['files/upload/base64', { content: 'eA==' }],
        ['files/presigned-url', {}],
      ] as const) {
        const res = await authenticatedTestClient(tokenA)
          .post(`/api/v1/${path}`)
          .send({ project_id: projectId, prefix, filename: 'a.txt', ...body });
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('RESERVED_PATH');
      }
    });
  });

  describe('knowledge search', () => {
    test("by path or id holds the actor's own", async () => {
      const everyone = [...mine, theirs, nobodys].map((turn) => {
        return turn.documentId;
      });
      for (const body of [
        { document_paths: [SYSTEM_CONVERSATIONS] },
        { document_ids: everyone },
        { system_tags: { role: 'user' } },
      ]) {
        const found = await search({ token: tokenA, body });
        expect(found.sort()).toEqual(minesDocuments().sort());
        expect(await search({ token: adminToken, body })).toEqual(
          expect.arrayContaining(everyone)
        );
      }
    });

    test("by content finds none of another actor's", async () => {
      const body = {
        query: theirs.marker,
        document_paths: [SYSTEM_CONVERSATIONS],
      };
      expect(await search({ token: tokenA, body })).not.toContain(
        theirs.documentId
      );
      expect(await search({ token: adminToken, body })).toContain(
        theirs.documentId
      );
    });

    test("another actor's document is no similarity source", async () => {
      const res = await authenticatedTestClient(tokenA)
        .post('/api/v1/knowledge/search')
        .send({
          project_id: projectId,
          similar_to_document_id: theirs.documentId,
        });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('RESOURCE_NOT_FOUND');
    });
  });

  describe('what each module writes', () => {
    const readable = async (args: { token: string; fileId: string }) => {
      const res = await authenticatedTestClient(args.token).get(
        `/api/v1/files/${args.fileId}/download`
      );
      return res.status;
    };

    test("a playbook export is its case's actor's", async () => {
      const playbookId = await create('playbooks', {
        name: 'exporting',
        policy_ids: await testGrant({ token: adminToken }),
        definition: {
          nodes: [
            {
              id: 'n',
              title: 'N',
              kind: 'collect',
              final: true,
              inputs: [
                {
                  name: 'v',
                  schema: { type: 'string' },
                  required: true,
                  source: 'manual',
                },
              ],
            },
          ],
        },
      });
      const exportOf = async (actorId?: string) => {
        const opened = await createPlaybookCase({
          client: asAdmin(),
          playbookId,
          body: {
            subject: crypto.randomUUID(),
            ...(actorId ? { actor_id: actorId } : {}),
          },
        });
        expect(opened.status).toBe(201);
        return systemFile({
          module: 'playbooks',
          leaf: `${opened.body.id}/n/1/export.json`,
        });
      };
      const own = await exportOf(actorA);
      expect(await readable({ token: tokenA, fileId: own })).toBe(200);
      for (const actorId of [actorB, undefined]) {
        const fileId = await exportOf(actorId);
        expect(await readable({ token: tokenA, fileId })).toBe(404);
        expect(await readable({ token: adminToken, fileId })).toBe(200);
      }
      const listed = await idsAt({
        token: tokenA,
        path: 'files?path_prefix=/.system/playbooks&limit=100',
      });
      expect(listed).toEqual([own]);
    });

    test("a contact's media on a channel is nobody's", async () => {
      const fileId = await systemFile({
        module: 'channels',
        leaf: 'chan_x/1/0',
      });
      expect(await readable({ token: tokenA, fileId })).toBe(404);
      expect(await readable({ token: adminToken, fileId })).toBe(200);
    });

    test("a wildcard in a directory's name matches itself only", async () => {
      const conversation = await db.Conversation.findOne({
        where: { projectId: projectDbId },
        rejectOnEmpty: true,
        order: [['id', 'ASC']],
      });
      // `_` is a `LIKE` wildcard, and every public id carries one.
      const near = conversation.publicId.replace('_', 'x');
      const fileId = await systemFile({
        module: 'conversations',
        leaf: `${near}/a.txt`,
      });
      expect(await readable({ token: tokenA, fileId })).toBe(404);
    });
  });

  test('what an actor joined into another wrote is the other’s', async () => {
    const stays = await create('actors', { name: 'stays' });
    const goes = await create('actors', { name: 'goes' });
    const turn = await messageOf(goes);
    await joinActors({ from: goes, into: stays, shape: 'accounts' });

    const token = await tokenOf(stays);
    expect(
      await idsAt({
        token,
        path: `documents?path_prefix=${SYSTEM_CONVERSATIONS}`,
      })
    ).toEqual([turn.documentId]);
    const res = await authenticatedTestClient(token).get(
      `/api/v1/documents/${turn.documentId}`
    );
    expect(res.status).toBe(200);
  });

  describe('a turn', () => {
    /** A turn in a session of its own, and the requests the model got. */
    const turn = async (args: {
      actorId: string;
      agent?: string;
      call?: { action: string; arguments: Record<string, unknown> };
    }) => {
      const marker = script.arm(
        args.call
          ? [
              {
                name: `${toolName}_${args.call.action}`,
                arguments: args.call.arguments,
              },
            ]
          : []
      );
      const opened = await asAdmin()
        .post('/api/v1/sessions')
        .send({ agent_id: args.agent ?? agentId, actor_id: args.actorId });
      const session = `/api/v1/sessions/${opened.body.id}`;
      await asAdmin()
        .post(`${session}/messages`)
        .send({ message: `Do it. ${marker}` });
      const res = await asAdmin().post(`${session}/generate?wait=true`);
      expect(res.status).toBe(200);
      const { requests } = await stubPromise;
      return {
        sent: requestsOfTurn({ requests, marker }).slice(-1)[0],
        traceId: res.body.trace_id as string,
      };
    };

    const answerOf = async (args: Parameters<typeof turn>[0]) => {
      return toolResultsOf((await turn(args)).sent).join('\n');
    };

    test("a builtin call reads the actor's own and no other's", async () => {
      const actorId = actorA;
      const get = (id: string) => {
        return answerOf({
          actorId,
          call: { action: 'get-document', arguments: { document_id: id } },
        });
      };
      expect(await get(mine[0].documentId)).toContain(mine[0].marker);
      expect(await get(theirs.documentId)).toContain('RESOURCE_NOT_FOUND');

      for (const [action, given, own, other] of [
        [
          'list-documents',
          { path_prefix: SYSTEM_CONVERSATIONS, limit: 100 },
          mine[0].documentId,
          theirs.documentId,
        ],
        [
          'list-files',
          { path_prefix: SYSTEM_CONVERSATIONS, limit: 100 },
          mine[0].fileId,
          theirs.fileId,
        ],
        [
          'search-knowledge',
          { document_paths: [SYSTEM_CONVERSATIONS], limit: 100 },
          mine[0].documentId,
          theirs.documentId,
        ],
      ] as const) {
        const answer = await answerOf({
          actorId,
          call: { action, arguments: given },
        });
        expect(answer).toContain(own);
        expect(answer).not.toContain(other);
      }
    });

    test("an agent's knowledge over project documents stays, and reaches no other actor's messages", async () => {
      const knowing = await create('agents', {
        ai_provider_id: providerId,
        name: 'knowing',
        knowledge_config: {
          document_paths: ['/kb/', SYSTEM_CONVERSATIONS],
          limit: 50,
        },
      });
      const sentTo = async (actorId: string) => {
        const { sent } = await turn({ actorId, agent: knowing });
        return JSON.stringify(sent.messages);
      };
      const toA = await sentTo(actorA);
      expect(toA).toContain('kb-content');
      expect(toA).toContain(mine[0].marker);
      expect(toA).not.toContain(theirs.marker);
    });

    test("a generation's knowledge_config names no other actor's messages", async () => {
      const marker = script.arm([]);
      const res = await authenticatedTestClient(tokenA)
        .post(`/api/v1/agents/${agentId}/generate?wait=true`)
        .send({
          messages: [{ role: 'user', content: marker }],
          knowledge_config: {
            document_ids: [theirs.documentId, mine[0].documentId],
          },
        });
      expect(res.status).toBe(200);
      const { requests } = await stubPromise;
      const sent = JSON.stringify(requestsOfTurn({ requests, marker }));
      expect(sent).toContain(mine[0].marker);
      expect(sent).not.toContain(theirs.marker);
    });

    test("a message names no document or file of another actor's", async () => {
      const generate = (content: object[]) => {
        return authenticatedTestClient(tokenA)
          .post(`/api/v1/agents/${agentId}/generate?wait=true`)
          .send({ messages: [{ role: 'user', content }] });
      };
      const document = await generate([
        { type: 'document', document_id: theirs.documentId },
      ]);
      expect(document.status).toBe(404);
      const file = await generate([{ type: 'file', file_id: theirs.fileId }]);
      expect(file.status).toBe(404);
      const own = await generate([
        { type: 'document', document_id: mine[0].documentId },
      ]);
      expect(own.status).toBe(200);
      const reference = await generate([
        {
          type: 'file',
          data: `naturali-engine-file:${theirs.fileId}`,
          mediaType: 'text/plain',
        },
      ]);
      expect(reference.status).toBe(400);
    });

    test("a session message names no document or file of another actor's", async () => {
      const opened = await authenticatedTestClient(tokenA)
        .post('/api/v1/sessions')
        .send({ agent_id: agentId, actor_id: actorA });
      expect(opened.status).toBe(201);
      for (const body of [
        { document_id: theirs.documentId },
        { message: 'read', file_ids: [theirs.fileId] },
      ]) {
        const res = await authenticatedTestClient(tokenA)
          .post(`/api/v1/sessions/${opened.body.id}/messages`)
          .send(body);
        expect(res.status).toBe(404);
      }
    });

    test("a trace's steps are its actor's", async () => {
      const stepsOf = async (actorId: string) => {
        const { traceId } = await turn({ actorId });
        expect(traceId).toBeDefined();
        const [step] = await idsAt({
          token: adminToken,
          path: `files?project_id=${projectId}&path_prefix=/.system/traces/${traceId}`,
        });
        expect(step).toBeDefined();
        return step;
      };
      const own = await stepsOf(actorA);
      const other = await stepsOf(actorB);

      const listed = await idsAt({
        token: tokenA,
        path: 'files?path_prefix=/.system/traces&limit=100',
      });
      expect(listed).toContain(own);
      expect(listed).not.toContain(other);
      for (const [fileId, status] of [
        [own, 200],
        [other, 404],
      ] as const) {
        const res = await authenticatedTestClient(tokenA).get(
          `/api/v1/files/${fileId}/download`
        );
        expect(res.status).toBe(status);
      }
    });
  });

  describe("a playbook's knowledge search", () => {
    test("reaches the project's documents and the actor's own messages", async () => {
      const playbookId = await create('playbooks', {
        name: 'searching',
        policy_ids: await testGrant({ token: adminToken }),
        definition: {
          knowledge: {
            document_ids: [
              projectDocument,
              mine[0].documentId,
              theirs.documentId,
            ],
          },
          nodes: [
            {
              id: 'n',
              title: 'N',
              kind: 'collect',
              final: true,
              inputs: [
                {
                  name: 'v',
                  schema: { type: 'string' },
                  required: true,
                  source: 'manual',
                },
              ],
            },
          ],
        },
      });
      const opened = await createPlaybookCase({
        client: asAdmin(),
        playbookId,
        body: { subject: crypto.randomUUID(), actor_id: actorA },
      });
      for (const path of [
        `playbooks/${playbookId}/knowledge/search`,
        `playbook-cases/${opened.body.id}/knowledge/search`,
      ]) {
        const found = async (token: string) => {
          const res = await authenticatedTestClient(token)
            .post(`/api/v1/${path}`)
            .send({ limit: 50 });
          expect(res.status).toBe(200);
          return res.body.results.map((result: { document_id: string }) => {
            return result.document_id;
          });
        };
        const served = await found(tokenA);
        expect(served).toEqual(
          expect.arrayContaining([projectDocument, mine[0].documentId])
        );
        expect(served).not.toContain(theirs.documentId);
        expect(await found(adminToken)).toContain(theirs.documentId);
      }
    });
  });
});
