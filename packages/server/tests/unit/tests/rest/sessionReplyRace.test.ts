import { Op } from '@ttoss/postgresdb';
import { db } from 'src/db';
import { lockForTransaction } from 'src/lib/advisoryLocks';
import { readFileBuffer } from 'src/lib/fileStorage';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import {
  type ChatCompletionsStub,
  startChatCompletionsStub,
  textCompletion,
} from '../../fixtures/chatCompletionsStub';
import { pollFor } from '../../fixtures/poll';
import { authenticatedTestClient } from '../../testClient';

/**
 * Two writers of one turn's reply both write its document before the claim
 * under the conversation's write lock: the loser leaves no document or object.
 */

const ANSWER = 'The refund was approved.';

type TurnFile = {
  documentId: string;
  storageType: string;
  storagePath: string;
};

describe("POST /api/v1/sessions/:session_id/generate storing a dead turn's reply", () => {
  let stub: ChatCompletionsStub;
  let token: string;
  let agentId: string;

  const api = () => {
    return authenticatedTestClient(token);
  };

  const waited = (args: { session: string; key: string }) => {
    return api()
      .post(`/api/v1/sessions/${args.session}/generate?wait=true`)
      .send({ idempotency_key: args.key });
  };

  /** What a process that died after settling leaves: the turn, no reply. */
  const loseReply = async (generationId: string) => {
    const lost = await db.ConversationMessage.destroy({
      where: { generationPublicId: generationId },
    });
    expect(lost).toBe(1);
    await db.Generation.update(
      {
        replyPending: true,
        replyStored: false,
        completedAt: new Date(Date.now() - 60_000),
      },
      { where: { publicId: generationId } }
    );
  };

  /** The documents filed under the conversation, with their objects. */
  const turnFiles = async (conversationId: string): Promise<TurnFile[]> => {
    const documents = await db.Document.findAll({
      include: [
        {
          model: db.File,
          as: 'file',
          required: true,
          where: {
            path: { [Op.like]: `/.system/conversations/${conversationId}/%` },
          },
        },
      ],
    });
    return documents.map((document) => {
      return {
        documentId: document.publicId,
        storageType: document.file?.storageType ?? '',
        storagePath: document.file?.storagePath ?? '',
      };
    });
  };

  const documentIds = (files: Array<{ documentId: string }>) => {
    return files
      .map((file) => {
        return file.documentId;
      })
      .sort();
  };

  /**
   * Sends `count` repeats while the conversation's write lock is held, and
   * releases it once each has written its reply's document.
   */
  const raceUnderLock = async (args: {
    session: string;
    key: string;
    conversationId: string;
    filedBefore: number;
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
      // Supertest is lazy: `then` sends the requests now.
      const racing = Promise.all([
        Promise.resolve(waited(args)),
        Promise.resolve(waited(args)),
      ]);
      const written = await pollFor({
        read: () => {
          return turnFiles(args.conversationId);
        },
        pick: (files) => {
          return files.length === args.filedBefore + 2 ? files : undefined;
        },
      });
      await holding.commit();
      return { written, repeats: await racing };
    } catch (error) {
      await holding.rollback().catch(() => {});
      throw error;
    }
  };

  beforeAll(async () => {
    stub = await startChatCompletionsStub();
    stub.reply(textCompletion(ANSWER));
    const setup = await setupProjectWithUsers({
      prefix: 'sessrace',
      policyActions: [],
      createNoPermUser: false,
    });
    token = setup.adminToken;
    const provider = await api().post('/api/v1/ai-providers').send({
      project_id: setup.projectId,
      name: 'Race Provider',
      provider: 'ollama',
      default_model: 'stub-model',
      base_url: stub.baseUrl,
    });
    expect(provider.status).toBe(201);
    const agent = await api().post('/api/v1/agents').send({
      project_id: setup.projectId,
      ai_provider_id: provider.body.id,
      name: 'Race Agent',
    });
    expect(agent.status).toBe(201);
    agentId = agent.body.id;
  });

  afterAll(async () => {
    await stub.close();
  });

  test('two repeats in flight leave one reply document, and no document or object of the loser', async () => {
    const session = await api()
      .post('/api/v1/sessions')
      .send({ agent_id: agentId });
    expect(session.status).toBe(201);
    const conversationId: string = session.body.conversation_id;
    const sent = await api()
      .post(`/api/v1/sessions/${session.body.id}/messages`)
      .send({ message: 'Was it approved?' });
    expect(sent.status).toBe(201);
    const key = 'race-1';
    const first = await waited({ session: session.body.id, key });
    expect(first.status).toBe(200);
    const generationId: string = first.body.generation_id;
    await loseReply(generationId);
    const before = await turnFiles(conversationId);

    const { written, repeats } = await raceUnderLock({
      session: session.body.id,
      key,
      conversationId,
      filedBefore: before.length,
    });

    expect(repeats[0].status).toBe(200);
    expect(repeats[1].status).toBe(200);
    const replyDocument: string = repeats[0].body.message.document_id;
    expect(repeats[1].body.message.document_id).toBe(replyDocument);
    expect(
      await db.ConversationMessage.count({
        where: { generationPublicId: generationId },
      })
    ).toBe(1);
    expect(documentIds(await turnFiles(conversationId))).toEqual(
      documentIds([...before, { documentId: replyDocument }])
    );
    const kept = new Set(
      documentIds([...before, { documentId: replyDocument }])
    );
    const lost = written.filter((file) => {
      return !kept.has(file.documentId);
    });
    expect(lost).toHaveLength(1);
    expect(await readFileBuffer(lost[0])).toBeNull();
  });
});
