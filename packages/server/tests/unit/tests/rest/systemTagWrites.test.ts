import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient, testClient } from '../../testClient';

const PREFIX_ENV = 'NATURALI_ENGINE_SYSTEM_TAG_PREFIX';

/**
 * An unrestricted credential writes `system_tags` keys under the deployment's
 * prefix on every tagged resource; nothing else writes them, and the
 * platform's own keys survive every such write.
 */
describe('system tag writes', () => {
  let adminToken: string;
  let userToken: string;
  let projectId: string;
  let previousPrefix: string | undefined;

  const admin = () => {
    return authenticatedTestClient(adminToken);
  };

  const createActor = async (externalId: string) => {
    const res = await authenticatedTestClient(userToken)
      .post('/api/v1/actors')
      .send({
        project_id: projectId,
        name: externalId,
        external_id: externalId,
      });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const readActorSystemTags = async (actorId: string) => {
    const res = await admin().get(`/api/v1/actors/${actorId}`);
    expect(res.status).toBe(200);
    return res.body.system_tags as Record<string, string>;
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'systagw',
      policyActions: [
        'actors:CreateActor',
        'actors:GetActor',
        'actors:UpdateActor',
        'actors:UpdateActorSystemTags',
        'conversations:CreateConversation',
        'conversations:GetConversation',
        'documents:GetDocument',
      ],
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;
    projectId = setup.projectId;
  });

  beforeEach(() => {
    previousPrefix = process.env[PREFIX_ENV];
    process.env[PREFIX_ENV] = 'platform_';
  });

  afterEach(() => {
    if (previousPrefix === undefined) delete process.env[PREFIX_ENV];
    else process.env[PREFIX_ENV] = previousPrefix;
  });

  describe('PUT /api/v1/actors/{actor_id}/system-tags', () => {
    test('writes the prefixed keys and answers the resulting bag', async () => {
      const actorId = await createActor('systagw-put');

      const res = await admin()
        .put(`/api/v1/actors/${actorId}/system-tags`)
        .send({ platform_product: 'devanity' });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ platform_product: 'devanity' });
      expect(await readActorSystemTags(actorId)).toEqual({
        platform_product: 'devanity',
      });
    });

    test('replaces the prefixed keys', async () => {
      const actorId = await createActor('systagw-replace');
      await admin()
        .put(`/api/v1/actors/${actorId}/system-tags`)
        .send({ platform_product: 'devanity', platform_tier: 'pro' });

      const res = await admin()
        .put(`/api/v1/actors/${actorId}/system-tags`)
        .send({ platform_product: 'track' });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ platform_product: 'track' });
    });

    test('refuses a key outside the prefix, naming it', async () => {
      const actorId = await createActor('systagw-outside');

      const res = await admin()
        .put(`/api/v1/actors/${actorId}/system-tags`)
        .send({ platform_product: 'devanity', team: 'red' });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expect(res.body.error.meta.keys).toEqual(['team']);
      expect(await readActorSystemTags(actorId)).toEqual({});
    });

    test("refuses an engine key such as 'actor'", async () => {
      const actorId = await createActor('systagw-engine-key');

      const res = await admin()
        .put(`/api/v1/actors/${actorId}/system-tags`)
        .send({ actor: 'actor_V1StGXR8Z5jdHi6B' });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('refuses every key when the deployment configures no prefix', async () => {
      const actorId = await createActor('systagw-no-prefix');
      delete process.env[PREFIX_ENV];

      const res = await admin()
        .put(`/api/v1/actors/${actorId}/system-tags`)
        .send({ platform_product: 'devanity' });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('refuses a body that is not an object of string values', async () => {
      const actorId = await createActor('systagw-shape');

      const res = await admin()
        .put(`/api/v1/actors/${actorId}/system-tags`)
        .send({ platform_product: ['devanity'] });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('returns 401 without credentials', async () => {
      const actorId = await createActor('systagw-401');

      const res = await testClient
        .put(`/api/v1/actors/${actorId}/system-tags`)
        .send({ platform_product: 'devanity' });

      expect(res.status).toBe(401);
    });

    test('returns 403 to a tenant credential, even one granted the action', async () => {
      const actorId = await createActor('systagw-403');

      const res = await authenticatedTestClient(userToken)
        .put(`/api/v1/actors/${actorId}/system-tags`)
        .send({ platform_product: 'devanity' });

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('ADMIN_CREDENTIAL_REQUIRED');
      expect(await readActorSystemTags(actorId)).toEqual({});
    });

    test('returns 404 for an unknown actor', async () => {
      const res = await admin()
        .put('/api/v1/actors/actor_V1StGXR8Z5jdHi6B/system-tags')
        .send({ platform_product: 'devanity' });

      expect(res.status).toBe(404);
    });
  });

  describe('PATCH /api/v1/actors/{actor_id}/system-tags', () => {
    test('merges into the prefixed keys', async () => {
      const actorId = await createActor('systagw-merge');
      await admin()
        .put(`/api/v1/actors/${actorId}/system-tags`)
        .send({ platform_product: 'devanity' });

      const res = await admin()
        .patch(`/api/v1/actors/${actorId}/system-tags`)
        .send({ platform_tier: 'pro' });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        platform_product: 'devanity',
        platform_tier: 'pro',
      });
    });

    test('returns 403 to a tenant credential', async () => {
      const actorId = await createActor('systagw-merge-403');

      const res = await authenticatedTestClient(userToken)
        .patch(`/api/v1/actors/${actorId}/system-tags`)
        .send({ platform_tier: 'pro' });

      expect(res.status).toBe(403);
    });
  });

  describe('the platform keys survive an operator write', () => {
    test('a turn document keeps conversation and role on a replace', async () => {
      const conversation = await authenticatedTestClient(userToken)
        .post('/api/v1/conversations')
        .send({ project_id: projectId });
      expect(conversation.status).toBe(201);
      const message = await admin()
        .post(`/api/v1/conversations/${conversation.body.id}/messages`)
        .send({ role: 'user', message: 'tamarind ledger' });
      expect(message.status).toBe(201);
      const documentId = message.body.document_id as string;

      await admin()
        .put(`/api/v1/documents/${documentId}/system-tags`)
        .send({ platform_product: 'devanity' });
      const res = await admin()
        .put(`/api/v1/documents/${documentId}/system-tags`)
        .send({});

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        conversation: conversation.body.id,
        role: 'user',
      });
    });
  });

  describe('PUT /api/v1/conversations/{conversation_id}/system-tags', () => {
    test('stamps the conversation, read back on the record', async () => {
      const conversation = await authenticatedTestClient(userToken)
        .post('/api/v1/conversations')
        .send({ project_id: projectId });

      const res = await admin()
        .put(`/api/v1/conversations/${conversation.body.id}/system-tags`)
        .send({ platform_product: 'devanity' });

      expect(res.status).toBe(200);
      const read = await admin().get(
        `/api/v1/conversations/${conversation.body.id}`
      );
      expect(read.body.system_tags).toEqual({ platform_product: 'devanity' });
    });
  });

  describe('every other tagged resource takes the write', () => {
    const paths: Record<string, string> = {};

    beforeAll(async () => {
      const provider = await admin().post('/api/v1/ai-providers').send({
        project_id: projectId,
        name: 'systagw provider',
        provider: 'ollama',
        default_model: 'llama3.2',
      });
      const agent = await admin().post('/api/v1/agents').send({
        project_id: projectId,
        name: 'systagw agent',
        ai_provider_id: provider.body.id,
      });
      const [session, store, file, collection] = await Promise.all([
        admin().post('/api/v1/sessions').send({ agent_id: agent.body.id }),
        admin()
          .post('/api/v1/memory-stores')
          .send({ project_id: projectId, name: 'systagw store' }),
        admin()
          .post('/api/v1/files/upload')
          .attach('file', Buffer.from('file'), {
            filename: 'systagw.txt',
            contentType: 'text/plain',
          })
          .field('project_id', projectId),
        admin()
          .post('/api/v1/collections')
          .send({ project_id: projectId, name: 'systagw' }),
      ]);
      const memory = await admin()
        .post('/api/v1/memories')
        .send({ memory_store_id: store.body.id, content: 'systagw memory' });
      const item = await admin()
        .put(`/api/v1/collections/${collection.body.id}/items/k1`)
        .send({ data: { n: 1 } });
      for (const res of [session, store, file, collection, memory, item]) {
        expect(res.status).toBeLessThan(300);
      }
      paths.session = `/api/v1/sessions/${session.body.id}`;
      paths.memory_store = `/api/v1/memory-stores/${store.body.id}`;
      paths.file = `/api/v1/files/${file.body.id}`;
      paths.memory = `/api/v1/memories/${memory.body.id}`;
      paths.collection_item = `/api/v1/collections/${collection.body.id}/items/k1`;
    }, 120_000);

    test.each(['session', 'memory_store', 'file', 'memory', 'collection_item'])(
      '%s: PUT writes the prefixed keys, read back on the record',
      async (resource) => {
        const res = await admin()
          .put(`${paths[resource]}/system-tags`)
          .send({ platform_product: 'devanity' });

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ platform_product: 'devanity' });
        const read = await admin().get(paths[resource]);
        expect(read.body.system_tags).toMatchObject({
          platform_product: 'devanity',
        });
      }
    );
  });
});
