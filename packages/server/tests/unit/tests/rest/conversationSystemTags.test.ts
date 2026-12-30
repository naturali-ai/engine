import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient, loginAs, testClient } from '../../testClient';

/**
 * A conversation turn is stamped with where it came from in `system_tags`, a
 * bag only the platform writes, so one filter or one `iam:SystemTag/<key>`
 * condition reaches an actor's turns — and only that actor's. `tags` stays
 * the tenant's, with no reserved keys.
 */
describe('conversation system tags', () => {
  let adminToken: string;
  let userToken: string;
  let projectId: string;

  const client = () => {
    return authenticatedTestClient(userToken);
  };

  const createActor = async (externalId: string) => {
    const res = await client().post('/api/v1/actors').send({
      project_id: projectId,
      name: externalId,
      external_id: externalId,
    });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const createConversation = async (actorId?: string) => {
    const res = await client()
      .post('/api/v1/conversations')
      .send({ project_id: projectId, actor_id: actorId, retrieval: 'embed' });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const addMessage = async (args: {
    conversationId: string;
    message: string;
    role?: string;
  }) => {
    const res = await client()
      .post(`/api/v1/conversations/${args.conversationId}/messages`)
      .send({ role: args.role ?? 'user', message: args.message });
    expect(res.status).toBe(201);
    return res.body.document_id as string;
  };

  const readDocument = async (documentId: string) => {
    const res = await client().get(`/api/v1/documents/${documentId}`);
    expect(res.status).toBe(200);
    return res.body as {
      tags?: Record<string, string>;
      system_tags: Record<string, string>;
    };
  };

  const searchDocumentIds = async (body: Record<string, unknown>) => {
    const res = await client()
      .post('/api/v1/knowledge/search')
      .send({ project_id: projectId, ...body });
    expect(res.status).toBe(200);
    return (res.body.results as Array<{ document_id?: string }>).map((r) => {
      return r.document_id;
    });
  };

  const principalWith = async (args: {
    username: string;
    statement: unknown[];
  }): Promise<string> => {
    const admin = authenticatedTestClient(adminToken);
    const user = await admin
      .post('/api/v1/users')
      .send({ username: args.username, password: `${args.username}pass` });
    expect(user.status).toBe(201);
    await admin
      .post(`/api/v1/projects/${projectId}/members`)
      .send({ user_id: user.body.id });
    const policy = await admin
      .post('/api/v1/policies')
      .send({ document: { statement: args.statement } });
    expect(policy.status).toBe(201);
    await admin
      .put(`/api/v1/users/${user.body.id}/policies`)
      .send({ policy_ids: [policy.body.id] });
    return loginAs(args.username, `${args.username}pass`);
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'systags',
      policyActions: [
        'actors:CreateActor',
        'conversations:CreateConversation',
        'conversations:GetConversation',
        'conversations:UpdateConversation',
        'documents:CreateDocument',
        'documents:GetDocument',
        'documents:ListDocuments',
        'documents:UpdateDocument',
        'knowledge:SearchKnowledge',
        'embeddings:CreateEmbeddings',
      ],
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;
    projectId = setup.projectId;
  });

  describe('the platform stamps a turn in system_tags', () => {
    test('a user turn carries the conversation, owner and role', async () => {
      const actorId = await createActor('systags-owner');
      const conversationId = await createConversation(actorId);
      const documentId = await addMessage({
        conversationId,
        message: 'tamarind ledger question',
      });

      const doc = await readDocument(documentId);
      expect(doc.system_tags).toEqual({
        conversation: conversationId,
        actor: actorId,
        role: 'user',
      });
      expect(doc.tags).toBeUndefined();
    });

    test('a conversation with no owner is stamped without an actor', async () => {
      const conversationId = await createConversation();
      const documentId = await addMessage({
        conversationId,
        message: 'ownerless turn',
      });

      const { system_tags: systemTags } = await readDocument(documentId);
      expect(systemTags).toMatchObject({ conversation: conversationId });
      expect(systemTags).not.toHaveProperty('actor');
    });

    test('a resource the platform stamped nothing on reads an empty bag', async () => {
      const created = await client()
        .post('/api/v1/documents')
        .send({ project_id: projectId, content: 'mine', path: '/mine/e.txt' });

      expect(created.status).toBe(201);
      expect(created.body.system_tags).toEqual({});
    });
  });

  describe('a tenant credential never writes system_tags', () => {
    test('a document create naming system_tags is refused', async () => {
      const res = await client()
        .post('/api/v1/documents')
        .send({
          project_id: projectId,
          content: 'mine',
          path: '/mine/b.txt',
          system_tags: { conversation: 'conv_impostor' },
        });

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('ADMIN_CREDENTIAL_REQUIRED');
    });

    test('a document update naming system_tags is refused', async () => {
      const created = await client()
        .post('/api/v1/documents')
        .send({ project_id: projectId, content: 'mine', path: '/mine/u.txt' });
      expect(created.status).toBe(201);

      const res = await client()
        .patch(`/api/v1/documents/${created.body.id}`)
        .send({ system_tags: { actor: 'actor_impostor' } });

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('ADMIN_CREDENTIAL_REQUIRED');
    });

    test('an actor create naming system_tags is refused', async () => {
      const res = await client()
        .post('/api/v1/actors')
        .send({
          project_id: projectId,
          name: 'impostor',
          system_tags: { actor: 'actor_impostor' },
        });

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('ADMIN_CREDENTIAL_REQUIRED');
    });

    test('tags have no reserved keys, and a system-looking one stays in tags', async () => {
      const created = await client()
        .post('/api/v1/documents')
        .send({ project_id: projectId, content: 'mine', path: '/mine/c.txt' });
      expect(created.status).toBe(201);

      const res = await client()
        .put(`/api/v1/documents/${created.body.id}/tags`)
        .send({ 'system.actor': 'actor_impostor', actor: 'actor_impostor' });

      expect(res.status).toBe(200);
      const doc = await readDocument(created.body.id);
      expect(doc.tags).toEqual({
        'system.actor': 'actor_impostor',
        actor: 'actor_impostor',
      });
      expect(doc.system_tags).toEqual({});
    });
  });

  describe('one system_tags filter selects an actor and nothing else', () => {
    let mineId: string;
    let theirsId: string;
    let mineActorId: string;
    let theirsActorId: string;
    let impostorId: string;

    beforeAll(async () => {
      mineActorId = await createActor('systags-mine');
      theirsActorId = await createActor('systags-theirs');
      // Both turns say the same thing, so only the actor filter separates them.
      mineId = await addMessage({
        conversationId: await createConversation(mineActorId),
        message: 'quince invoice discrepancy',
      });
      theirsId = await addMessage({
        conversationId: await createConversation(theirsActorId),
        message: 'quince invoice discrepancy',
      });
      const impostor = await client()
        .post('/api/v1/documents')
        .send({
          project_id: projectId,
          content: 'quince invoice discrepancy',
          path: '/mine/impostor.txt',
          tags: { actor: mineActorId },
        });
      expect(impostor.status).toBe(201);
      impostorId = impostor.body.id;
    });

    test('returns that actor’s turns, with their system tags', async () => {
      const res = await client()
        .post('/api/v1/knowledge/search')
        .send({
          project_id: projectId,
          query: 'quince invoice discrepancy',
          system_tags: { actor: mineActorId },
        });

      expect(res.status).toBe(200);
      const mine = (
        res.body.results as Array<{
          document_id?: string;
          system_tags?: Record<string, string>;
        }>
      ).find((r) => {
        return r.document_id === mineId;
      });
      expect(mine?.system_tags).toMatchObject({ actor: mineActorId });
    });

    test('and never another actor’s, nor a tenant tag of the same key', async () => {
      const ids = await searchDocumentIds({
        query: 'quince invoice discrepancy',
        system_tags: { actor: mineActorId },
      });

      expect(ids).not.toContain(theirsId);
      expect(ids).not.toContain(impostorId);
    });

    test('a tags filter of the same pair never reads system_tags', async () => {
      const ids = await searchDocumentIds({
        query: 'quince invoice discrepancy',
        tags: { actor: mineActorId },
      });

      expect(ids).not.toContain(mineId);
    });

    test('the filter alone is a search, reaching the reserved root', async () => {
      const ids = await searchDocumentIds({
        system_tags: { actor: mineActorId },
      });
      const bare = await searchDocumentIds({
        query: 'quince invoice discrepancy',
      });

      expect(ids).toContain(mineId);
      expect(bare).not.toContain(mineId);
    });

    test('a non-string filter value is refused', async () => {
      const res = await client()
        .post('/api/v1/knowledge/search')
        .send({ project_id: projectId, system_tags: { actor: 7 } });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('an unauthenticated search is 401', async () => {
      const res = await testClient
        .post('/api/v1/knowledge/search')
        .send({ project_id: projectId, system_tags: { actor: mineActorId } });

      expect(res.status).toBe(401);
    });

    test('a caller without knowledge:SearchKnowledge is 403', async () => {
      const token = await principalWith({
        username: 'systagsnosearch',
        statement: [
          {
            effect: 'Allow',
            action: ['documents:GetDocument'],
            resource: [`srn:project/${projectId}`],
          },
        ],
      });
      const res = await authenticatedTestClient(token)
        .post('/api/v1/knowledge/search')
        .send({ project_id: projectId, system_tags: { actor: mineActorId } });

      expect(res.status).toBe(403);
    });

    test('an iam:SystemTag Allow admits that actor’s turns only', async () => {
      const token = await principalWith({
        username: 'systagsallow',
        statement: [
          {
            effect: 'Allow',
            action: ['documents:GetDocument'],
            resource: [`srn:project/${projectId}`],
            condition: {
              StringEquals: { 'iam:SystemTag/actor': mineActorId },
            },
          },
        ],
      });
      const reader = authenticatedTestClient(token);

      expect((await reader.get(`/api/v1/documents/${mineId}`)).status).toBe(
        200
      );
      expect((await reader.get(`/api/v1/documents/${theirsId}`)).status).toBe(
        403
      );
      // A tenant tag of the same key is not a system tag.
      expect((await reader.get(`/api/v1/documents/${impostorId}`)).status).toBe(
        403
      );
    });

    test('an iam:SystemTag Deny refuses that actor’s turns only', async () => {
      const token = await principalWith({
        username: 'systagsdeny',
        statement: [
          {
            effect: 'Allow',
            action: ['documents:GetDocument'],
            resource: [`srn:project/${projectId}`],
          },
          {
            effect: 'Deny',
            action: ['documents:GetDocument'],
            resource: [`srn:project/${projectId}`],
            condition: {
              StringEquals: { 'iam:SystemTag/actor': mineActorId },
            },
          },
        ],
      });
      const reader = authenticatedTestClient(token);

      expect((await reader.get(`/api/v1/documents/${mineId}`)).status).toBe(
        403
      );
      expect((await reader.get(`/api/v1/documents/${theirsId}`)).status).toBe(
        200
      );
    });

    test('a listing leaves out the turns an iam:SystemTag condition excludes', async () => {
      const token = await principalWith({
        username: 'systagslist',
        statement: [
          {
            effect: 'Allow',
            action: ['documents:ListDocuments'],
            resource: [`srn:project/${projectId}`],
            condition: {
              StringNotEquals: { 'iam:SystemTag/actor': theirsActorId },
            },
          },
        ],
      });
      const res = await authenticatedTestClient(token).get(
        `/api/v1/documents?project_id=${projectId}&path_prefix=/.system/conversations/&limit=100`
      );

      expect(res.status).toBe(200);
      const ids = (res.body.data as Array<{ id: string }>).map((d) => {
        return d.id;
      });
      expect(ids).toContain(mineId);
      expect(ids).not.toContain(theirsId);
    });
  });
});
