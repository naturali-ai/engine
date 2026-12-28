import { db } from 'src/db';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { pollFor } from '../../fixtures/poll';
import { authenticatedTestClient } from '../../testClient';

/**
 * A document delete that commits after the fork read the parent's messages and
 * before it copies them: the fork holds no message naming the deleted
 * document, as the parent no longer does.
 */
describe('Session fork racing a document delete', () => {
  let adminToken: string;
  let userToken: string;
  let agentId: string;

  const client = () => {
    return authenticatedTestClient(userToken);
  };

  const listMessages = async (sessionId: string) => {
    const session = await client().get(`/api/v1/sessions/${sessionId}`);
    const res = await client().get(
      `/api/v1/conversations/${session.body.conversation_id}/messages`
    );
    return (res.body.data as Array<{ document_id: string }>).map((m) => {
      return m.document_id;
    });
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'forkdel',
      policyActions: [
        'agents:CreateSession',
        'agents:GetSession',
        'agents:SendSessionMessage',
        'conversations:GetConversation',
      ],
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;

    const provider = await authenticatedTestClient(adminToken)
      .post('/api/v1/ai-providers')
      .send({
        project_id: setup.projectId,
        name: 'Fork Delete Provider',
        provider: 'ollama',
        default_model: 'llama3.2',
      });
    const agent = await authenticatedTestClient(adminToken)
      .post('/api/v1/agents')
      .send({
        project_id: setup.projectId,
        ai_provider_id: provider.body.id,
        name: 'Fork Delete Agent',
      });
    agentId = agent.body.id;
  });

  /**
   * Starts the fork while another transaction holds the agent's row, so the
   * fork has read the parent's messages and waits to insert its session; runs
   * `meanwhile` there, then releases the row and answers the fork.
   */
  const forkWhile = async (args: {
    parentId: string;
    meanwhile: () => Promise<void>;
  }) => {
    const holding = await db.sequelize.transaction();
    try {
      await db.Agent.findOne({
        where: { publicId: agentId },
        lock: holding.LOCK.UPDATE,
        transaction: holding,
      });
      // Supertest is lazy: `then` sends the request now.
      const forking = client()
        .post(`/api/v1/sessions/${args.parentId}/fork`)
        .send({})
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
      await args.meanwhile();
      await holding.commit();
      return await forking;
    } catch (error) {
      await holding.rollback().catch(() => {});
      throw error;
    }
  };

  test('omits the message whose document a delete committed meanwhile', async () => {
    const parent = await client()
      .post('/api/v1/sessions')
      .send({ agent_id: agentId });
    for (const message of ['First', 'Second', 'Third']) {
      await client()
        .post(`/api/v1/sessions/${parent.body.id}/messages`)
        .send({ message });
    }
    const [first, deleted, third] = await listMessages(parent.body.id);

    const fork = await forkWhile({
      parentId: parent.body.id,
      meanwhile: async () => {
        const res = await authenticatedTestClient(adminToken).delete(
          `/api/v1/documents/${deleted}`
        );
        expect(res.status).toBe(204);
      },
    });

    expect(fork.status).toBe(201);
    expect(await listMessages(parent.body.id)).toEqual([first, third]);
    expect(await listMessages(fork.body.id)).toEqual([first, third]);
  });
});
