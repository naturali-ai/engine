import { db } from 'src/db';

import {
  type ChatCompletionsStub,
  startChatCompletionsStub,
  type StubReply,
  textCompletion,
} from '../../fixtures/chatCompletionsStub';
import { pollUntil } from '../../fixtures/poll';
import { authenticatedTestClient, loginAs, testClient } from '../../testClient';

/**
 * What happens to a session while its background turn runs. The model is a
 * local server that holds its answer, since the turn runs on the queue.
 */
describe('a session whose background turn is running', () => {
  let stub: ChatCompletionsStub;
  let token: string;
  let agentId: string;
  let held: Array<(reply: StubReply) => void> = [];

  const post = async (path: string, body: object, status: number) => {
    const res = await authenticatedTestClient(token)
      .post(`/api/v1${path}`)
      .send(body);
    expect({ status: res.status, body: res.body }).toMatchObject({ status });
    return res.body;
  };

  const get = async (path: string) => {
    const res = await authenticatedTestClient(token).get(`/api/v1${path}`);
    expect(res.status).toBe(200);
    return res.body;
  };

  const say = (sessionId: string, message: string) => {
    return post(`/sessions/${sessionId}/messages`, { message }, 201);
  };

  const untilHeld = (count: number) => {
    return pollUntil({
      read: () => {
        return held.length;
      },
      done: (length) => {
        return length >= count;
      },
    });
  };

  const untilSettled = (generationId: string) => {
    return pollUntil({
      read: () => {
        return get(`/generations/${generationId}`);
      },
      done: ({ status }) => {
        return status !== 'running';
      },
    });
  };

  const contents = async (sessionId: string): Promise<string[]> => {
    const { data } = await get(`/sessions/${sessionId}/messages?order=asc`);
    return data.map((message: { content: string }) => {
      return message.content;
    });
  };

  /** A session whose turn waits on the model. */
  const startTurn = async (args: object = {}) => {
    const session = await post(
      '/sessions',
      { agent_id: agentId, ...args },
      201
    );
    await post(
      `/conversations/${session.conversation_id}/messages`,
      { message: 'Hello', role: 'user' },
      201
    );
    const accepted = await post(`/sessions/${session.id}/generate`, {}, 202);
    await untilHeld(1);
    return {
      sessionId: session.id as string,
      generationId: accepted.generation_id as string,
    };
  };

  beforeAll(async () => {
    stub = await startChatCompletionsStub({});
    await testClient
      .post('/api/v1/users/bootstrap')
      .send({ username: 'bgsessions', password: 'supersecret' });
    token = await loginAs('bgsessions', 'supersecret');
    const project = await post('/projects', { name: 'Background Turns' }, 201);
    const provider = await post(
      '/ai-providers',
      {
        project_id: project.id,
        name: 'Held Provider',
        provider: 'ollama',
        default_model: 'stub-model',
        base_url: stub.baseUrl,
      },
      201
    );
    const agent = await post(
      '/agents',
      { project_id: project.id, ai_provider_id: provider.id, name: 'Held' },
      201
    );
    agentId = agent.id;
  });

  beforeEach(() => {
    held = [];
    stub.reply(() => {
      return new Promise<StubReply>((resolve) => {
        held.push(resolve);
      });
    });
  });

  afterAll(async () => {
    await stub.close();
  });

  test('its reply goes after the messages it read, before one sent meanwhile', async () => {
    const { generationId, sessionId } = await startTurn();
    await say(sessionId, 'Follow-up?');

    held[0](textCompletion('Hi there'));
    await untilSettled(generationId);

    const stored = await pollUntil({
      read: () => {
        return contents(sessionId);
      },
      done: (messages) => {
        return messages.length === 3;
      },
    });
    expect(stored).toEqual(['Hello', 'Hi there', 'Follow-up?']);
  });

  test('a new request stops it and starts another', async () => {
    const { generationId, sessionId } = await startTurn();

    const second = await post(`/sessions/${sessionId}/generate`, {}, 202);

    const first = await untilSettled(generationId);
    expect(first.status).toBe('failed');
    expect(first.error.code).toBe('GENERATION_ABORTED');
    await untilHeld(2);
    held[1](textCompletion('Second reply'));
    expect((await untilSettled(second.generation_id)).status).toBe('completed');
  });

  test('once it settled, the session takes another turn', async () => {
    const { generationId, sessionId } = await startTurn();
    held[0](textCompletion('One'));
    await untilSettled(generationId);
    expect((await get(`/sessions/${sessionId}`)).generating_at).toBeNull();

    const next = await post(`/sessions/${sessionId}/generate`, {}, 202);
    await untilHeld(2);
    held[1](textCompletion('Two'));
    expect((await untilSettled(next.generation_id)).status).toBe('completed');
  });

  test('a message to a busy auto_generate session is saved and starts nothing', async () => {
    const { generationId, sessionId } = await startTurn({
      auto_generate: true,
    });

    const saved = await say(sessionId, 'Message while busy');

    expect(saved).toMatchObject({
      role: 'user',
      content: 'Message while busy',
    });
    expect(held).toHaveLength(1);
    held[0](textCompletion('Done'));
    await untilSettled(generationId);
  });

  test('a streamed turn refused before it is recorded answers the refusal', async () => {
    const session = await post('/sessions', { agent_id: agentId }, 201);
    const closed = await authenticatedTestClient(token)
      .patch(`/api/v1/sessions/${session.id}`)
      .send({ status: 'closed' });
    expect(closed.status).toBe(200);

    const refused = await post(
      `/sessions/${session.id}/generate`,
      { stream: true },
      409
    );

    expect(refused.error.code).toBe('SESSION_CLOSED');
  });

  describe('taken by another process', () => {
    // Claims each item as it commits, as a faster process would.
    beforeAll(async () => {
      await db.sequelize.query(
        `CREATE FUNCTION taken_elsewhere() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
           NEW.claimed_at := now();
           NEW.lease_expires_at := now() + interval '1 hour';
           RETURN NEW;
         END $$`
      );
      await db.sequelize.query(
        `CREATE TRIGGER taken_elsewhere BEFORE INSERT ON queue_items
           FOR EACH ROW WHEN (NEW.queue = 'background_generations')
           EXECUTE FUNCTION taken_elsewhere()`
      );
    });

    afterAll(async () => {
      await db.sequelize.query('DROP TRIGGER taken_elsewhere ON queue_items');
    });

    test('this process lets go of it, and refuses a second turn meanwhile', async () => {
      jest.useFakeTimers({ advanceTimers: true });
      try {
        const session = await post('/sessions', { agent_id: agentId }, 201);
        await say(session.id, 'Hello');
        await post(`/sessions/${session.id}/generate`, {}, 202);

        await jest.advanceTimersByTimeAsync(61_000);

        const second = await post(`/sessions/${session.id}/generate`, {}, 409);
        expect(second.error.code).toBe('GENERATION_ALREADY_IN_PROGRESS');
        expect(held).toHaveLength(0);
      } finally {
        jest.useRealTimers();
      }
    });
  });
});
