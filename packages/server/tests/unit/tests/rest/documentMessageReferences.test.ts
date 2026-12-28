import { db } from 'src/db';
import { lockForTransaction } from 'src/lib/advisoryLocks';
import type { Response } from 'supertest';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { captureEvents } from '../../fixtures/eventCapture';
import { pollFor } from '../../fixtures/poll';
import { authenticatedTestClient } from '../../testClient';

/**
 * A turn document belongs to the conversation it is filed under: deleting it,
 * or its conversation, session or actor, deletes every message naming it. Any
 * other document a message names is refused with `409 DOCUMENT_HAS_MESSAGES`.
 */
describe('Deleting a document a conversation message names', () => {
  let adminToken: string;
  let projectId: string;
  let agentId: string;

  const admin = () => {
    return authenticatedTestClient(adminToken);
  };

  const createConversation = async (args: { actorId?: string } = {}) => {
    const res = await admin()
      .post('/api/v1/conversations')
      .send({ project_id: projectId, actor_id: args.actorId });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const addTurn = async (args: {
    conversationId: string;
    role: 'user' | 'assistant';
    message: string;
  }) => {
    const res = await admin()
      .post(`/api/v1/conversations/${args.conversationId}/messages`)
      .send({ message: args.message, role: args.role });
    expect(res.status).toBe(201);
    return res.body.document_id as string;
  };

  /** A session whose conversation names `documentId` in a message. */
  const referenceFromSession = async (documentId: string) => {
    const session = await admin()
      .post('/api/v1/sessions')
      .send({ agent_id: agentId, auto_generate: false });
    expect(session.status).toBe(201);
    const res = await admin()
      .post(`/api/v1/sessions/${session.body.id}/messages`)
      .send({ document_id: documentId });
    expect(res.status).toBeLessThan(300);
    return {
      sessionId: session.body.id as string,
      conversationId: session.body.conversation_id as string,
    };
  };

  const messageDocumentIds = async (conversationId: string) => {
    const res = await admin().get(
      `/api/v1/conversations/${conversationId}/messages`
    );
    expect(res.status).toBe(200);
    return (res.body.data as Array<{ document_id: string }>).map((message) => {
      return message.document_id;
    });
  };

  const documentStatus = async (documentId: string) => {
    return (await admin().get(`/api/v1/documents/${documentId}`)).status;
  };

  /** Conversation A with a user and an assistant turn, both named by B. */
  const sharedTurns = async (args: { actorId?: string } = {}) => {
    const ownerId = await createConversation(args);
    const turns = [
      await addTurn({ conversationId: ownerId, role: 'user', message: 'Hi' }),
      await addTurn({
        conversationId: ownerId,
        role: 'assistant',
        message: 'Hello',
      }),
    ];
    const referrer = await referenceFromSession(turns[1]);
    return { ownerId, turns, referrer };
  };

  /**
   * Starts `DELETE /documents/{id}` while another transaction holds an
   * uncommitted message naming the document in `conversationId`, commits that
   * message once the delete waits on it, and answers the delete.
   */
  const deleteWhileMessageAdded = async (args: {
    documentId: string;
    conversationId: string;
  }) => {
    const [document, conversation] = await Promise.all([
      db.Document.findOne({ where: { publicId: args.documentId } }),
      db.Conversation.findOne({ where: { publicId: args.conversationId } }),
    ]);
    const adding = await db.sequelize.transaction();
    try {
      await db.ConversationMessage.create(
        {
          conversationId: conversation?.id,
          documentId: document?.id,
          role: 'user',
          position: 0,
        },
        { transaction: adding }
      );
      // Supertest is lazy: `then` sends the request now.
      const deleting = admin()
        .delete(`/api/v1/documents/${args.documentId}`)
        .then((res) => {
          return res;
        });
      await pollFor({
        read: async () => {
          const [rows] = await db.sequelize.query(
            `SELECT 1 FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock'`
          );
          return rows.length;
        },
        pick: (waiters) => {
          return waiters === 1 || undefined;
        },
      });
      await adding.commit();
      return await deleting;
    } catch (error) {
      await adding.rollback().catch(() => {});
      throw error;
    }
  };

  /**
   * Sends `send` while another transaction holds the conversation's write
   * lock, so the message has read its document and waits to insert it; runs
   * `meanwhile` there, then releases the lock and answers the message.
   */
  const addMessageWhile = async (args: {
    conversationId: string;
    send: () => PromiseLike<Response>;
    meanwhile: () => Promise<void>;
  }) => {
    const conversation = await db.Conversation.findOne({
      where: { publicId: args.conversationId },
    });
    const holding = await db.sequelize.transaction();
    try {
      await lockForTransaction({
        sequelize: db.sequelize,
        transaction: holding,
        namespace: 'conversationWrites',
        id: conversation?.id as number,
      });
      // Supertest is lazy: `then` sends the request now.
      const adding = Promise.resolve(args.send());
      await pollFor({
        read: async () => {
          const [rows] = await db.sequelize.query(
            `SELECT 1 FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock'`
          );
          return rows.length;
        },
        pick: (waiters) => {
          return waiters === 1 || undefined;
        },
      });
      await args.meanwhile();
      await holding.commit();
      return await adding;
    } catch (error) {
      await holding.rollback().catch(() => {});
      throw error;
    }
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'docrefs',
      policyActions: [],
      createNoPermUser: false,
    });
    adminToken = setup.adminToken;
    projectId = setup.projectId;
    const provider = await admin().post('/api/v1/ai-providers').send({
      project_id: projectId,
      name: 'Document References Provider',
      provider: 'ollama',
      default_model: 'llama3.2',
    });
    const agent = await admin().post('/api/v1/agents').send({
      project_id: projectId,
      ai_provider_id: provider.body.id,
      name: 'Document References Agent',
    });
    agentId = agent.body.id;
  });

  describe('a turn document', () => {
    test('DELETE /documents/{id} deletes every message naming it', async () => {
      const { ownerId, turns, referrer } = await sharedTurns();

      const deleted = await admin().delete(`/api/v1/documents/${turns[1]}`);
      expect(deleted.status).toBe(204);

      expect(await documentStatus(turns[1])).toBe(404);
      expect(await messageDocumentIds(ownerId)).toEqual([turns[0]]);
      expect(await messageDocumentIds(referrer.conversationId)).toEqual([]);
    });

    test('DELETE /documents/{id} deletes a message added while it runs', async () => {
      const { ownerId, turns } = await sharedTurns();
      const addedTo = await createConversation();

      const deleted = await deleteWhileMessageAdded({
        documentId: turns[1],
        conversationId: addedTo,
      });
      expect(deleted.status).toBe(204);

      expect(await documentStatus(turns[1])).toBe(404);
      expect(await messageDocumentIds(addedTo)).toEqual([]);
      expect(await messageDocumentIds(ownerId)).toEqual([turns[0]]);
    });

    test('each message it takes is announced as deleted in its conversation', async () => {
      const { turns, referrer } = await sharedTurns();

      const events = await captureEvents({
        type: 'conversation_messages.deleted',
        where: (event) => {
          return event.data.document_id === turns[1];
        },
        count: 2,
        settle: true,
        action: () => {
          return admin().delete(`/api/v1/documents/${turns[1]}`);
        },
      });

      expect(events).toHaveLength(2);
      expect(
        events.map((event) => {
          return event.data.conversation_id;
        })
      ).toContain(referrer.conversationId);
    });

    test('DELETE /documents/{id} deletes it when its conversation is gone', async () => {
      const { ownerId, turns, referrer } = await sharedTurns();
      // The state a delete that kept a still-named turn document left behind.
      await db.Conversation.destroy({ where: { publicId: ownerId } });

      const deleted = await admin().delete(`/api/v1/documents/${turns[1]}`);
      expect(deleted.status).toBe(204);

      expect(await documentStatus(turns[1])).toBe(404);
      expect(await messageDocumentIds(referrer.conversationId)).toEqual([]);
    });

    test('deleting its conversation deletes every turn document and every message naming one', async () => {
      const { ownerId, turns, referrer } = await sharedTurns();

      const deleted = await admin().delete(`/api/v1/conversations/${ownerId}`);
      expect(deleted.status).toBe(204);

      for (const documentId of turns) {
        expect(await documentStatus(documentId)).toBe(404);
      }
      expect(await messageDocumentIds(referrer.conversationId)).toEqual([]);
    });

    test('deleting its session deletes every turn document and every message naming one', async () => {
      const session = await admin()
        .post('/api/v1/sessions')
        .send({ agent_id: agentId, auto_generate: false });
      const ownerId = session.body.conversation_id as string;
      const turns = [
        await addTurn({ conversationId: ownerId, role: 'user', message: 'Q' }),
        await addTurn({
          conversationId: ownerId,
          role: 'assistant',
          message: 'A',
        }),
      ];
      const referrer = await referenceFromSession(turns[1]);

      const deleted = await admin().delete(
        `/api/v1/sessions/${session.body.id}`
      );
      expect(deleted.status).toBe(204);

      for (const documentId of turns) {
        expect(await documentStatus(documentId)).toBe(404);
      }
      expect(await messageDocumentIds(referrer.conversationId)).toEqual([]);
    });

    test('deleting its actor deletes every turn document and every message naming one', async () => {
      const actor = await admin()
        .post('/api/v1/actors')
        .send({ project_id: projectId, name: 'Turn Owner' });
      const { turns, referrer } = await sharedTurns({ actorId: actor.body.id });

      const deleted = await admin().delete(`/api/v1/actors/${actor.body.id}`);
      expect(deleted.status).toBe(200);

      for (const documentId of turns) {
        expect(await documentStatus(documentId)).toBe(404);
      }
      expect(await messageDocumentIds(referrer.conversationId)).toEqual([]);
    });

    test('deleting a conversation that only names it keeps it while its owner holds it', async () => {
      const { ownerId, turns, referrer } = await sharedTurns();

      const deleted = await admin().delete(
        `/api/v1/sessions/${referrer.sessionId}`
      );
      expect(deleted.status).toBe(204);

      expect(await documentStatus(turns[1])).toBe(200);
      expect(await messageDocumentIds(ownerId)).toEqual(turns);
    });

    test('removing a message that only names it keeps it while its owner holds it', async () => {
      const { ownerId, turns, referrer } = await sharedTurns();

      const removed = await admin().delete(
        `/api/v1/conversations/${referrer.conversationId}/messages/${turns[1]}`
      );
      expect(removed.status).toBe(204);

      expect(await documentStatus(turns[1])).toBe(200);
      expect(await messageDocumentIds(ownerId)).toEqual(turns);
    });
  });

  describe('any other document', () => {
    const createDocument = async (path: string) => {
      const res = await admin()
        .post('/api/v1/documents')
        .send({ project_id: projectId, content: 'Quarterly notes', path });
      expect(res.status).toBe(201);
      return res.body.id as string;
    };

    test('DELETE /documents/{id} is 409 naming the conversations, and the message stays readable', async () => {
      const documentId = await createDocument('/notes/refused.txt');
      const referrer = await referenceFromSession(documentId);

      const refused = await admin().delete(`/api/v1/documents/${documentId}`);
      expect(refused.status).toBe(409);
      expect(refused.body.error.code).toBe('DOCUMENT_HAS_MESSAGES');
      expect(refused.body.error.meta).toEqual({
        conversation_ids: [referrer.conversationId],
        conversation_count: 1,
      });

      expect(await documentStatus(documentId)).toBe(200);
      const messages = await admin().get(
        `/api/v1/conversations/${referrer.conversationId}/messages`
      );
      expect(messages.body.data).toEqual([
        expect.objectContaining({
          document_id: documentId,
          content: 'Quarterly notes',
        }),
      ]);
    });

    test('DELETE /documents/{id} is 409 when a message naming it is added while it runs', async () => {
      const documentId = await createDocument('/notes/raced.txt');
      const addedTo = await createConversation();

      const refused = await deleteWhileMessageAdded({
        documentId,
        conversationId: addedTo,
      });
      expect(refused.status).toBe(409);
      expect(refused.body.error.code).toBe('DOCUMENT_HAS_MESSAGES');
      expect(refused.body.error.meta).toEqual({
        conversation_ids: [addedTo],
        conversation_count: 1,
      });

      expect(await documentStatus(documentId)).toBe(200);
      expect(await messageDocumentIds(addedTo)).toEqual([documentId]);
    });

    test('DELETE /documents/{id} deletes it once no message names it', async () => {
      const documentId = await createDocument('/notes/released.txt');
      const referrer = await referenceFromSession(documentId);
      await admin().delete(
        `/api/v1/conversations/${referrer.conversationId}/messages/${documentId}`
      );

      const deleted = await admin().delete(`/api/v1/documents/${documentId}`);
      expect(deleted.status).toBe(204);
    });

    test('deleting the conversation naming it keeps it', async () => {
      const documentId = await createDocument('/notes/kept.txt');
      const referrer = await referenceFromSession(documentId);

      const deleted = await admin().delete(
        `/api/v1/sessions/${referrer.sessionId}`
      );
      expect(deleted.status).toBe(204);

      expect(await documentStatus(documentId)).toBe(200);
    });
  });

  describe('a message naming a document deleted while it is added', () => {
    test('POST /sessions/{id}/messages with document_id is 404 for the document', async () => {
      const created = await admin().post('/api/v1/documents').send({
        project_id: projectId,
        content: 'Deleted meanwhile',
        path: '/notes/deleted-meanwhile.txt',
      });
      const documentId = created.body.id as string;
      const session = await admin()
        .post('/api/v1/sessions')
        .send({ agent_id: agentId, auto_generate: false });

      const added = await addMessageWhile({
        conversationId: session.body.conversation_id,
        send: () => {
          return admin()
            .post(`/api/v1/sessions/${session.body.id}/messages`)
            .send({ document_id: documentId });
        },
        meanwhile: async () => {
          const deleted = await admin().delete(
            `/api/v1/documents/${documentId}`
          );
          expect(deleted.status).toBe(204);
        },
      });

      expect(added.status).toBe(404);
      expect(added.body.error.code).toBe('RESOURCE_NOT_FOUND');
      expect(added.body.error.message).toContain(documentId);
      expect(await messageDocumentIds(session.body.conversation_id)).toEqual(
        []
      );
    });

    test('POST /conversations/{id}/messages is 404 for the turn document', async () => {
      const conversationId = await createConversation();
      let documentId = '';

      const added = await addMessageWhile({
        conversationId,
        send: () => {
          return admin()
            .post(`/api/v1/conversations/${conversationId}/messages`)
            .send({ message: 'Deleted meanwhile', role: 'user' });
        },
        meanwhile: async () => {
          const turn = await db.Document.findOne({ order: [['id', 'DESC']] });
          documentId = turn?.publicId as string;
          const deleted = await admin().delete(
            `/api/v1/documents/${documentId}`
          );
          expect(deleted.status).toBe(204);
        },
      });

      expect(added.status).toBe(404);
      expect(added.body.error.code).toBe('RESOURCE_NOT_FOUND');
      expect(added.body.error.message).toContain(documentId);
      expect(await messageDocumentIds(conversationId)).toEqual([]);
    });
  });
});
