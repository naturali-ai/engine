import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient } from '../../testClient';

const PREFIX_ENV = 'NATURALI_ENGINE_SYSTEM_TAG_PREFIX';

type Write = (args: {
  token: string;
  systemTags?: unknown;
}) => Promise<{ status: number; body: Record<string, unknown> }>;

/**
 * An unrestricted credential stamps `system_tags` in the create or update
 * body of a tagged resource, held to the `system-tags` write's rules; any
 * other credential is refused, and the record is not written.
 */
describe('system_tags in a create or update body', () => {
  let adminToken: string;
  let userToken: string;
  let projectId: string;
  let agentId: string;
  let collectionId: string;
  let previousPrefix: string | undefined;
  let sequence = 0;

  const unique = (label: string) => {
    sequence += 1;
    return `systagb-${label}-${sequence}`;
  };

  const as = (token: string) => {
    return authenticatedTestClient(token);
  };

  const withTags = (systemTags: unknown) => {
    return systemTags === undefined ? {} : { system_tags: systemTags };
  };

  const creates: Record<string, Write> = {
    'POST /actors': ({ token, systemTags }) => {
      return as(token)
        .post('/api/v1/actors')
        .send({
          project_id: projectId,
          name: unique('actor'),
          ...withTags(systemTags),
        });
    },
    'PUT /collections/{collection_id}/items/{key}': ({ token, systemTags }) => {
      return as(token)
        .put(`/api/v1/collections/${collectionId}/items/${unique('item')}`)
        .send({ data: { n: 1 }, ...withTags(systemTags) });
    },
    'POST /conversations': ({ token, systemTags }) => {
      return as(token)
        .post('/api/v1/conversations')
        .send({ project_id: projectId, ...withTags(systemTags) });
    },
    'POST /documents': ({ token, systemTags }) => {
      return as(token)
        .post('/api/v1/documents')
        .send({
          project_id: projectId,
          content: 'A stamped document.',
          filename: `${unique('doc')}.txt`,
          ...withTags(systemTags),
        });
    },
    'POST /files': ({ token, systemTags }) => {
      return as(token)
        .post('/api/v1/files')
        .send({
          project_id: projectId,
          filename: `${unique('file')}.txt`,
          ...withTags(systemTags),
        });
    },
    'POST /files/upload/base64': ({ token, systemTags }) => {
      return as(token)
        .post('/api/v1/files/upload/base64')
        .send({
          project_id: projectId,
          content: Buffer.from('stamped').toString('base64'),
          filename: `${unique('upload')}.txt`,
          ...withTags(systemTags),
        });
    },
    // A store of its own: the unit suite embeds every text alike, so a second
    // memory in one store is a duplicate of the first.
    'POST /memories': async ({ token, systemTags }) => {
      const store = await as(adminToken)
        .post('/api/v1/memory-stores')
        .send({ project_id: projectId, name: unique('memory-store') });
      return as(token)
        .post('/api/v1/memories')
        .send({
          memory_store_id: store.body.id,
          content: `A stamped fact ${unique('memory')}`,
          ...withTags(systemTags),
        });
    },
    'POST /memory-stores': ({ token, systemTags }) => {
      return as(token)
        .post('/api/v1/memory-stores')
        .send({
          project_id: projectId,
          name: unique('store'),
          ...withTags(systemTags),
        });
    },
    'POST /sessions': ({ token, systemTags }) => {
      return as(token)
        .post('/api/v1/sessions')
        .send({ agent_id: agentId, ...withTags(systemTags) });
    },
  };

  /** Creates the record as the operator, then updates it as `token`. */
  const updates: Record<string, Write> = {
    'PATCH /actors/{actor_id}': async ({ token, systemTags }) => {
      const { body } = await creates['POST /actors']({ token: adminToken });
      return as(token)
        .patch(`/api/v1/actors/${body.id}`)
        .send(withTags(systemTags));
    },
    'PATCH /collections/{collection_id}/items/{key}': async ({
      token,
      systemTags,
    }) => {
      const { body } = await creates[
        'PUT /collections/{collection_id}/items/{key}'
      ]({ token: adminToken });
      return as(token)
        .patch(`/api/v1/collections/${collectionId}/items/${body.key}`)
        .send(withTags(systemTags));
    },
    'PUT /collections/{collection_id}/items/{key} (existing)': async ({
      token,
      systemTags,
    }) => {
      const { body } = await creates[
        'PUT /collections/{collection_id}/items/{key}'
      ]({ token: adminToken });
      return as(token)
        .put(`/api/v1/collections/${collectionId}/items/${body.key}`)
        .send({ data: { n: 2 }, ...withTags(systemTags) });
    },
    'PATCH /conversations/{conversation_id}': async ({ token, systemTags }) => {
      const { body } = await creates['POST /conversations']({
        token: adminToken,
      });
      return as(token)
        .patch(`/api/v1/conversations/${body.id}`)
        .send({ name: 'renamed', ...withTags(systemTags) });
    },
    'PATCH /documents/{document_id}': async ({ token, systemTags }) => {
      const { body } = await creates['POST /documents']({ token: adminToken });
      return as(token)
        .patch(`/api/v1/documents/${body.id}`)
        .send(withTags(systemTags));
    },
    'PUT /memories/{memory_id}': async ({ token, systemTags }) => {
      const { body } = await creates['POST /memories']({ token: adminToken });
      return as(token)
        .put(`/api/v1/memories/${body.id}`)
        .send(withTags(systemTags));
    },
    'PUT /memory-stores/{memory_store_id}': async ({ token, systemTags }) => {
      const { body } = await creates['POST /memory-stores']({
        token: adminToken,
      });
      return as(token)
        .put(`/api/v1/memory-stores/${body.id}`)
        .send(withTags(systemTags));
    },
    'PATCH /sessions/{session_id}': async ({ token, systemTags }) => {
      const { body } = await creates['POST /sessions']({ token: adminToken });
      return as(token)
        .patch(`/api/v1/sessions/${body.id}`)
        .send(withTags(systemTags));
    },
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'systagb',
      policyActions: [
        'actors:CreateActor',
        'actors:UpdateActor',
        'agents:CreateSession',
        'agents:UpdateSession',
        'collections:PutCollectionItem',
        'collections:UpdateCollectionItem',
        'conversations:CreateConversation',
        'conversations:UpdateConversation',
        'documents:CreateDocument',
        'documents:UpdateDocument',
        'files:CreateFile',
        'files:UploadFile',
        'memories:CreateMemory',
        'memories:CreateMemoryStore',
        'memories:UpdateMemory',
        'memories:UpdateMemoryStore',
      ],
      createNoPermUser: false,
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;
    projectId = setup.projectId;

    const provider = await as(adminToken).post('/api/v1/ai-providers').send({
      project_id: projectId,
      name: 'System tag bodies',
      provider: 'ollama',
      default_model: 'llama3.2',
    });
    const agent = await as(adminToken).post('/api/v1/agents').send({
      project_id: projectId,
      ai_provider_id: provider.body.id,
      name: 'System tag bodies',
    });
    agentId = agent.body.id;
    const collection = await as(adminToken)
      .post('/api/v1/collections')
      .send({ project_id: projectId, name: unique('collection') });
    collectionId = collection.body.id;
  });

  beforeEach(() => {
    previousPrefix = process.env[PREFIX_ENV];
    process.env[PREFIX_ENV] = 'platform_';
  });

  afterEach(() => {
    if (previousPrefix === undefined) delete process.env[PREFIX_ENV];
    else process.env[PREFIX_ENV] = previousPrefix;
  });

  describe.each(Object.entries(creates))('%s', (_route, create) => {
    test('stores the operator keys on the record it creates', async () => {
      const response = await create({
        token: adminToken,
        systemTags: { platform_product: 'devanity' },
      });

      expect(response.status).toBe(201);
      expect(response.body.system_tags).toEqual({
        platform_product: 'devanity',
      });
    });

    test('403 to a tenant credential granted the create', async () => {
      const refused = await create({
        token: userToken,
        systemTags: { platform_product: 'devanity' },
      });
      const allowed = await create({ token: userToken });

      expect(refused.status).toBe(403);
      expect(refused.body).toMatchObject({
        error: { code: 'ADMIN_CREDENTIAL_REQUIRED' },
      });
      expect(allowed.status).toBe(201);
    });

    test('400 for a key outside the prefix, naming it', async () => {
      const response = await create({
        token: adminToken,
        systemTags: { platform_product: 'devanity', team: 'red' },
      });

      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({
        error: { code: 'VALIDATION_FAILED', meta: { keys: ['team'] } },
      });
    });
  });

  describe.each(Object.entries(updates))('%s', (_route, update) => {
    test('replaces the operator keys of the record', async () => {
      const response = await update({
        token: adminToken,
        systemTags: { platform_product: 'track' },
      });

      expect(response.status).toBe(200);
      expect(response.body.system_tags).toEqual({ platform_product: 'track' });
    });

    test('403 to a tenant credential granted the update', async () => {
      const response = await update({
        token: userToken,
        systemTags: { platform_product: 'track' },
      });

      expect(response.status).toBe(403);
      expect(response.body).toMatchObject({
        error: { code: 'ADMIN_CREDENTIAL_REQUIRED' },
      });
    });

    test('400 for a key outside the prefix', async () => {
      const response = await update({
        token: adminToken,
        systemTags: { team: 'red' },
      });

      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({
        error: { code: 'VALIDATION_FAILED' },
      });
    });
  });
});
