import { db } from 'src/db';
import { backgroundGenerations, startedPayload } from 'src/lib/generationQueue';
import { sweepExpiredGenerations } from 'src/lib/generationSweep';
import { claimItems, drainQueue, startEffect } from 'src/lib/queue';

import {
  type ChatCompletionsStub,
  startChatCompletionsStub,
  type StubReply,
  textCompletion,
  toolCallCompletion,
} from '../../fixtures/chatCompletionsStub';
import { pollUntil } from '../../fixtures/poll';
import {
  deleteReplyBeforeStore,
  repliesOf,
} from '../../fixtures/replyDeletedMidStore';
import { secretSentinel } from '../../fixtures/secretSentinel';
import { authenticatedTestClient, loginAs, testClient } from '../../testClient';

/**
 * Generations accepted with `202`, as items of the `background_generations`
 * queue. This process runs none on its own (`GENERATION_WORKER_DISABLED`), so
 * each drain is another worker: it holds nothing of the request, and starts the
 * turn from its item. A killed worker is one that claims and does nothing more.
 */
const LEASE_MS = backgroundGenerations.leaseTtlMs() + 1000;
const DAY_MS = 24 * 3600 * 1000;
const CREDENTIAL = secretSentinel({ label: 'credential' });
const CONTENT = secretSentinel({ label: 'content' });

const later = (ms: number) => {
  return new Date(Date.now() + ms);
};

const drain = (ms = 0) => {
  return drainQueue({ queue: backgroundGenerations, now: later(ms) });
};

/** A worker that claims the one item due and dies. */
const claimAndDie = async () => {
  const claimed = await claimItems({
    queue: backgroundGenerations,
    limit: 10,
    now: later(0),
  });
  expect(claimed).toHaveLength(1);
  return claimed[0];
};

const items = () => {
  return db.QueueItem.findAll({
    where: { queue: backgroundGenerations.name },
    order: [['id', 'ASC']],
  });
};

let stub: ChatCompletionsStub;
let token: string;
let projectId: string;
let providerId: string;
let toolId: string;
let toolName: string;
let agentId: string;

const asAdmin = () => {
  return authenticatedTestClient(token);
};

const post = async (path: string, body: object, status = 201) => {
  const res = await asAdmin().post(`/api/v1${path}`).send(body);
  expect({ status: res.status, body: res.body }).toMatchObject({ status });
  return res.body;
};

const say = (content: unknown = 'hello') => {
  return { messages: [{ role: 'user', content }] };
};

const accept = async (body: object = say(), agent = agentId) => {
  const accepted = await post(`/agents/${agent}/generate`, body, 202);
  expect(accepted.status).toBe('accepted');
  return accepted.generation_id as string;
};

const read = async (generationId: string) => {
  const res = await asAdmin().get(`/api/v1/generations/${generationId}`);
  expect(res.status).toBe(200);
  return res.body;
};

const createAgent = async (args: object = {}) => {
  const agent = await post('/agents', {
    project_id: projectId,
    ai_provider_id: providerId,
    name: 'Background',
    instructions: 'FIRST-INSTRUCTIONS',
    tool_bindings: [{ tool_id: toolId }],
    max_steps: 3,
    ...args,
  });
  return agent.id as string;
};

beforeAll(async () => {
  process.env.GENERATION_WORKER_DISABLED = 'true';
  stub = await startChatCompletionsStub({
    routes: {
      '/lookup': () => {
        return { body: { found: true } };
      },
    },
  });
  await testClient
    .post('/api/v1/users/bootstrap')
    .send({ username: 'bgadmin', password: 'supersecret' });
  token = await loginAs('bgadmin', 'supersecret');
  projectId = (await post('/projects', { name: 'Background' })).id;
  providerId = (
    await post('/ai-providers', {
      project_id: projectId,
      name: 'Background Provider',
      provider: 'ollama',
      default_model: 'stub-model',
      base_url: stub.baseUrl,
    })
  ).id;
  const tool = await post('/tools', {
    project_id: projectId,
    name: 'lookup',
    type: 'http',
    description: 'Looks up.',
    parameters: { type: 'object', properties: {} },
    execute: {
      url: `${stub.baseUrl}/lookup`,
      method: 'POST',
      headers: { 'x-credential': '{{context:credential}}' },
    },
  });
  toolId = tool.id;
  toolName = tool.name;
  agentId = await createAgent();
});

beforeEach(async () => {
  await db.QueueItem.destroy({ where: {}, truncate: true });
  stub.reply(textCompletion('Done.'));
  stub.completions.length = 0;
  stub.routeRequests.length = 0;
});

afterAll(async () => {
  delete process.env.GENERATION_WORKER_DISABLED;
  await stub.close();
});

describe('a generation accepted with 202', () => {
  test('waits on the queue for any worker, which runs it once', async () => {
    const id = await accept();
    expect(await items()).toHaveLength(1);
    expect((await read(id)).status).toBe('running');
    expect(stub.completions).toHaveLength(0);

    expect(await drain()).toBe(1);

    expect((await read(id)).status).toBe('completed');
    expect(stub.completions).toHaveLength(1);
    expect(await items()).toHaveLength(0);
  });

  test('interrupted before its model call, it starts again', async () => {
    const id = await accept();
    await claimAndDie();
    expect(await drain()).toBe(0);

    expect(await drain(LEASE_MS)).toBe(1);

    expect((await read(id)).status).toBe('completed');
    expect(stub.completions).toHaveLength(1);
  });

  test('interrupted once it started, it fails and is not repeated', async () => {
    const id = await accept();
    const item = await claimAndDie();
    await startEffect({
      queue: backgroundGenerations,
      item,
      payload: startedPayload(item.payload),
    });

    expect(await drain(LEASE_MS)).toBe(1);

    const settled = await read(id);
    expect(settled.status).toBe('failed');
    expect(settled.error.code).toBe('GENERATION_INTERRUPTED');
    expect(stub.completions).toHaveLength(0);
    expect(await drain(DAY_MS)).toBe(0);
  });

  test('a worker that takes the item mid-call leaves the live turn alone', async () => {
    let answer = (_reply: StubReply): void => {};
    stub.reply(() => {
      return new Promise<StubReply>((resolve) => {
        answer = resolve;
      });
    });
    const id = await accept();
    const running = drain();
    await pollUntil({
      read: () => {
        return stub.completions.length;
      },
      done: (count) => {
        return count === 1;
      },
    });

    await drain(LEASE_MS);
    expect((await read(id)).status).toBe('running');

    answer(textCompletion('Done.'));
    await running;
    expect((await read(id)).status).toBe('completed');
    expect(stub.completions).toHaveLength(1);
  });

  test('the lease sweep leaves one that waits on the queue', async () => {
    const id = await accept();
    await sweepExpiredGenerations({ now: later(DAY_MS) });
    expect((await read(id)).status).toBe('running');
    await drain();
    expect((await read(id)).status).toBe('completed');
  });

  test('a turn that settled meanwhile is not run', async () => {
    const id = await accept();
    await db.Generation.update(
      { status: 'failed' },
      { where: { publicId: id } }
    );
    expect(await drain()).toBe(1);
    expect(stub.completions).toHaveLength(0);
    expect(await items()).toHaveLength(0);
  });

  test('one no worker can start fails with why', async () => {
    const id = await accept();
    const [item] = await items();
    await item.update({ payload: { generation_id: id, turn: 'unreadable' } });
    for (let attempt = 0; attempt < backgroundGenerations.attempts; attempt++) {
      await drain((attempt + 1) * DAY_MS);
    }
    const settled = await read(id);
    expect(settled.status).toBe('failed');
    expect(settled.error.code).toBe('INTERNAL_ERROR');
    expect(stub.completions).toHaveLength(0);
    const [failed] = await items();
    expect(failed.payload).toEqual({ generation_id: id });
  });

  test('a repeated idempotency key enqueues nothing more', async () => {
    const send = () => {
      return asAdmin()
        .post(`/api/v1/agents/${agentId}/generate`)
        .set('Idempotency-Key', 'once')
        .send(say());
    };
    const first = await send();
    const second = await send();
    expect(second.status).toBe(202);
    expect(second.body.generation_id).toBe(first.body.generation_id);
    expect(await items()).toHaveLength(1);
  });

  test('a waited one stays in its request', async () => {
    const res = await asAdmin()
      .post(`/api/v1/agents/${agentId}/generate?wait=true`)
      .send(say());
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('completed');
    expect(await items()).toHaveLength(0);
  });
});

describe('what a worker starts a generation with', () => {
  test('is what was accepted, whatever changed since', async () => {
    const agent = await createAgent();
    const id = await accept(say(), agent);
    const res = await asAdmin()
      .patch(`/api/v1/agents/${agent}`)
      .send({ instructions: 'SECOND-INSTRUCTIONS' });
    expect(res.status).toBe(200);

    await drain();

    expect((await read(id)).agent_version).toBe(1);
    const sent = JSON.stringify(stub.completions[0].body);
    expect(sent).toContain('FIRST-INSTRUCTIONS');
    expect(sent).not.toContain('SECOND-INSTRUCTIONS');
    expect(sent).toContain('hello');
  });

  test('does not run a tool_output message again', async () => {
    const id = await accept({
      ...say({ type: 'tool_output', tool_id: toolId, input: {} }),
      tool_context: { credential: CREDENTIAL },
    });
    expect(stub.routeRequests).toHaveLength(1);
    await claimAndDie();

    await drain(LEASE_MS);

    expect((await read(id)).status).toBe('completed');
    expect(stub.routeRequests).toHaveLength(1);
    expect(JSON.stringify(stub.completions[0].body)).toContain('found');
  });

  test('carries the tool_context to its tool calls', async () => {
    stub.reply((request) => {
      return JSON.stringify(request.body).includes('"role":"tool"')
        ? textCompletion('Found.')
        : toolCallCompletion([{ id: 'call_1', name: toolName, args: {} }]);
    });
    const id = await accept({
      ...say(),
      tool_context: { credential: CREDENTIAL },
    });

    await drain();

    expect((await read(id)).status).toBe('completed');
    expect(stub.routeRequests).toHaveLength(1);
    expect(stub.routeRequests[0].headers['x-credential']).toBe(CREDENTIAL);
  });
});

describe('what an item holds', () => {
  const acceptSecret = () => {
    return accept({
      ...say(CONTENT),
      tool_context: { credential: CREDENTIAL },
    });
  };

  const expectSealed = async () => {
    const stored = JSON.stringify(await items());
    expect(stored).not.toContain(CONTENT);
    expect(stored).not.toContain(CREDENTIAL);
  };

  test('content and credentials are encrypted, and gone once the turn starts', async () => {
    const id = await acceptSecret();
    await expectSealed();

    let atCall: unknown;
    stub.reply(async () => {
      atCall = (await items()).map(({ effectStartedAt, payload }) => {
        return { payload, started: effectStartedAt !== null };
      });
      return textCompletion('Done.');
    });
    await drain();
    expect(atCall).toEqual([{ payload: { generation_id: id }, started: true }]);
  });

  test('an item that ends without its turn starting keeps neither', async () => {
    const id = await acceptSecret();
    await db.QueueItem.update(
      { failures: backgroundGenerations.attempts - 1 },
      { where: {} }
    );
    await claimAndDie();
    await drain(LEASE_MS);
    const [failed] = await items();
    expect(failed.failedAt).not.toBeNull();
    expect(failed.payload).toEqual({ generation_id: id });
    expect((await read(id)).error.code).toBe('GENERATION_INTERRUPTED');
  });

  test.each(['generations', 'traces'])(
    'a purge through /%s takes a turn not yet started with it',
    async (collection) => {
      const id = await acceptSecret();
      const target = collection === 'traces' ? (await read(id)).trace_id : id;
      const purged = await asAdmin().delete(
        `/api/v1/${collection}/${target}/content`
      );
      expect(purged.status).toBe(200);

      expect(await items()).toHaveLength(0);
      expect((await read(id)).status).toBe('failed');
      expect(await drain(DAY_MS)).toBe(0);
      expect(stub.completions).toHaveLength(0);
    }
  );

  test('a zero-retention turn is never written: it stays in its process', async () => {
    const agent = await createAgent({ trace_content_mode: 'none' });
    const id = await accept(say(CONTENT), agent);
    expect(await items()).toHaveLength(0);
    const settled = await pollUntil({
      read: () => {
        return read(id);
      },
      done: (generation) => {
        return generation.status !== 'running';
      },
    });
    expect(settled.status).toBe('completed');
  });
});

describe('a conversation turn accepted with 202', () => {
  const openSession = async () => {
    const session = await post('/sessions', { agent_id: agentId });
    await post(`/sessions/${session.id}/messages`, { message: 'hi' });
    return session as { id: string; conversation_id: string };
  };

  const texts = async (conversationId: string) => {
    const res = await asAdmin().get(
      `/api/v1/conversations/${conversationId}/messages`
    );
    return res.body.data.map((message: { content: string }) => {
      return message.content;
    }) as string[];
  };

  test('of a session: interrupted before it started, its reply still lands', async () => {
    const session = await openSession();
    const accepted = await post(`/sessions/${session.id}/generate`, {}, 202);
    expect(accepted).toMatchObject({
      status: 'accepted',
      session_id: session.id,
    });
    await claimAndDie();

    expect(await drain(LEASE_MS)).toBe(1);

    expect((await read(accepted.generation_id)).status).toBe('completed');
    expect(await texts(session.conversation_id)).toEqual(['hi', 'Done.']);
    const again = await asAdmin()
      .post(`/api/v1/sessions/${session.id}/generate?wait=true`)
      .send({});
    expect(again.status).toBe(200);
  });

  test('of a session: it is busy while its turn waits', async () => {
    const session = await openSession();
    await post(`/sessions/${session.id}/generate`, {}, 202);
    const second = await asAdmin()
      .post(`/api/v1/sessions/${session.id}/generate`)
      .send({});
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('GENERATION_ALREADY_IN_PROGRESS');
  });

  test('of a session: interrupted once started, it frees the session', async () => {
    const session = await openSession();
    const accepted = await post(`/sessions/${session.id}/generate`, {}, 202);
    const item = await claimAndDie();
    await startEffect({ queue: backgroundGenerations, item });
    await drain(LEASE_MS);
    expect((await read(accepted.generation_id)).error.code).toBe(
      'GENERATION_INTERRUPTED'
    );
    const again = await asAdmin()
      .post(`/api/v1/sessions/${session.id}/generate?wait=true`)
      .send({});
    expect(again.status).toBe(200);
    expect(await texts(session.conversation_id)).toEqual(['hi', 'Done.']);
  });

  test('of a conversation: any worker answers it', async () => {
    const session = await openSession();
    const accepted = await post(
      `/conversations/${session.conversation_id}/generate`,
      { agent_id: agentId },
      202
    );
    expect(await items()).toHaveLength(1);
    await drain();
    expect((await read(accepted.generation_id)).status).toBe('completed');
    expect(await texts(session.conversation_id)).toEqual(['hi', 'Done.']);
  });

  test('of a conversation: it stores no reply deleted between settling and its store', async () => {
    const session = await openSession();
    const accepted = await post(
      `/conversations/${session.conversation_id}/generate`,
      { agent_id: agentId },
      202
    );

    const drained = await deleteReplyBeforeStore({
      conversationId: session.conversation_id,
      generationId: accepted.generation_id,
      store: drain,
    });

    expect(drained).toEqual({ status: 'fulfilled', value: 1 });
    expect(await repliesOf(accepted.generation_id)).toBe(0);
    expect(await texts(session.conversation_id)).toEqual(['hi']);
  });
});
