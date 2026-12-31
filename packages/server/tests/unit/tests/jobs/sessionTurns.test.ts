import { db } from 'src/db';
import { withOutboundToolHeaders } from 'src/lib/causationHeader';
import { createInlineDecision } from 'src/lib/decisions';
import { runWithCausationChain } from 'src/lib/eventCausation';
import { claimItems, drainQueue, startEffect } from 'src/lib/queue';
import { encryptValue } from 'src/lib/secrets';
import { sessionTurns } from 'src/lib/sessionTurnQueue';

import { approvalAnswer } from '../../fixtures/approvalDecisions';
import {
  type ChatCompletionsStub,
  startChatCompletionsStub,
  type StubReply,
  textCompletion,
  toolCallCompletion,
} from '../../fixtures/chatCompletionsStub';
import { captureEvents } from '../../fixtures/eventCapture';
import { holdsThroughout, pollUntil } from '../../fixtures/poll';
import { secretSentinel } from '../../fixtures/secretSentinel';
import { authenticatedTestClient, loginAs, testClient } from '../../testClient';

/**
 * The turns no request waits for: the one a message delay postpones, and the
 * one that continues an agent once a person decides. Each is an item of the
 * `session_turns` queue. A killed worker is one that claims an item and does
 * nothing more: this process runs no item on its own
 * (`SESSION_TURN_WORKER_DISABLED`), and each drain is another worker.
 */
const DELAY_SECONDS = 60;
const LEASE_MS = sessionTurns.leaseTtlMs() + 1000;
const DUE = DELAY_SECONDS * 1000 + 1000;
const CREDENTIAL = secretSentinel({ label: 'turns' });
const RETRIES_MS = 24 * 3600 * 1000;

const later = (ms: number) => {
  return new Date(Date.now() + ms);
};

const drain = (ms = 0) => {
  return drainQueue({ queue: sessionTurns, now: later(ms) });
};

/** A worker that claims what is due and dies. */
const claimAndDie = async (ms = 0) => {
  const items = await claimItems({
    queue: sessionTurns,
    limit: 10,
    now: later(ms),
  });
  expect(items).toHaveLength(1);
  return items[0];
};

const gate = () => {
  let open = (): void => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
};

const items = () => {
  return db.QueueItem.findAll({
    where: { queue: sessionTurns.name },
    order: [['id', 'ASC']],
  });
};

let stub: ChatCompletionsStub;
let refund: () => StubReply | Promise<StubReply>;
let token: string;
let projectId: string;
let projectDbId: number;
let agentId: string;
let chainedAgentId: string;

const asAdmin = () => {
  return authenticatedTestClient(token);
};

const post = async (path: string, body: object, status = 201) => {
  const res = await asAdmin().post(`/api/v1${path}`).send(body);
  expect({ status: res.status, body: res.body }).toMatchObject({ status });
  return res.body;
};

const openSession = (args: object = {}) => {
  return post('/sessions', { agent_id: agentId, ...args });
};

const openDelayed = () => {
  return openSession({
    auto_generate: true,
    message_delay_seconds: DELAY_SECONDS,
  });
};

const say = (session: { id: string }, body: object) => {
  return post(`/sessions/${session.id}/messages`, body);
};

const generationsOf = async (session: { id: string }) => {
  const res = await asAdmin()
    .get('/api/v1/generations')
    .query({ session_id: session.id });
  expect(res.status).toBe(200);
  return res.body.data as Array<Record<string, unknown>>;
};

const texts = async (session: { conversation_id: string }) => {
  const res = await asAdmin().get(
    `/api/v1/conversations/${session.conversation_id}/messages`
  );
  return res.body.data.map((message: { content: string }) => {
    return message.content;
  }) as string[];
};

const refunds = () => {
  return stub.routeRequests;
};

beforeAll(async () => {
  process.env.SESSION_TURN_WORKER_DISABLED = 'true';
  stub = await startChatCompletionsStub({
    routes: {
      '/refunds': () => {
        return refund();
      },
    },
  });
  await testClient
    .post('/api/v1/users/bootstrap')
    .send({ username: 'turnsadmin', password: 'supersecret' });
  token = await loginAs('turnsadmin', 'supersecret');

  projectId = (await post('/projects', { name: 'Turns' })).id;
  const project = await db.Project.findOne({ where: { publicId: projectId } });
  projectDbId = project!.id as number;
  const provider = await post('/ai-providers', {
    project_id: projectId,
    name: 'Turns Provider',
    provider: 'ollama',
    default_model: 'stub-model',
    base_url: stub.baseUrl,
  });
  const guardrail = await post('/guardrails', {
    project_id: projectId,
    name: 'Refunds Need Sign-off',
    document: { class: 'require_decision' },
  });
  const tool = await post('/tools', {
    project_id: projectId,
    name: 'refund_order',
    type: 'http',
    description: 'Refunds an order.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string' } },
    },
    execute: { url: `${stub.baseUrl}/refunds`, method: 'POST' },
    guardrail_ids: [guardrail.id],
  });
  const agentCalling = async (toolId: string) => {
    const agent = await post('/agents', {
      project_id: projectId,
      ai_provider_id: provider.id,
      name: `Agent of ${toolId}`,
      tool_bindings: [{ tool_id: toolId }],
      max_steps: 3,
    });
    return agent.id as string;
  };
  agentId = await agentCalling(tool.id);

  // Held by a decider's guardrail and by one naming none: two people in turn.
  const policy = await post('/policies', {
    project_id: projectId,
    document: { statement: [{ effect: 'Allow', action: ['tools:CallTool'] }] },
  });
  const decider = await post('/deciders', {
    project_id: projectId,
    policy_ids: [policy.id],
    name: 'First approver',
    answerer: { type: 'person' },
    questions: [{ type: 'approval', name: 'approval', instructions: 'Run?' }],
  });
  const first = await post('/guardrails', {
    project_id: projectId,
    name: 'Refunds Need The First Approver',
    document: { class: 'require_decision' },
    decider_id: decider.id,
  });
  const chained = await post('/tools', {
    project_id: projectId,
    name: 'refund_order',
    type: 'http',
    description: 'Refunds an order.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string' } },
    },
    execute: { url: `${stub.baseUrl}/refunds`, method: 'POST' },
    guardrail_ids: [first.id, guardrail.id],
  });
  chainedAgentId = await agentCalling(chained.id);
});

beforeEach(async () => {
  await db.QueueItem.destroy({ where: {}, truncate: true });
  stub.reply(textCompletion('Done.'));
  stub.completions.length = 0;
  stub.routeRequests.length = 0;
  refund = () => {
    return { body: { refunded: true } };
  };
});

afterAll(async () => {
  delete process.env.SESSION_TURN_WORKER_DISABLED;
  await stub.close();
});

describe('a delayed turn', () => {
  test('waits its delay on the queue, then runs once', async () => {
    const session = await openDelayed();
    expect((await say(session, { message: 'hello' })).role).toBe('user');

    expect(await drain()).toBe(0);
    expect(await generationsOf(session)).toHaveLength(0);
    expect(await drain(DUE)).toBe(1);
    expect(await texts(session)).toEqual(['hello', 'Done.']);
    expect(await items()).toHaveLength(0);
  });

  test('a new message postpones it, from whichever process received it', async () => {
    const session = await openDelayed();
    await say(session, { message: 'one' });
    const [first] = await items();
    await Promise.all([
      say(session, { message: 'two' }),
      say(session, { message: 'three' }),
    ]);
    const pending = await items();
    expect(pending).toHaveLength(1);
    expect(pending[0].availableAt.getTime()).toBeGreaterThan(
      first.availableAt.getTime()
    );
    expect(await drain(DUE)).toBe(1);
    expect(await generationsOf(session)).toHaveLength(1);
  });

  test('closing the session cancels it', async () => {
    const session = await openDelayed();
    await say(session, { message: 'never mind' });
    const res = await asAdmin()
      .patch(`/api/v1/sessions/${session.id}`)
      .send({ status: 'closed' });
    expect(res.status).toBe(200);
    expect(await items()).toHaveLength(0);
  });

  test("its caller's stored authority waits encrypted, and is restored whole", async () => {
    const key = await post('/api-keys', {
      name: 'mint',
      project_id: projectId,
    });
    const minted = await authenticatedTestClient(key.key)
      .post('/api/v1/iam/tokens')
      .send({
        policy: { statement: [{ effect: 'Allow', action: ['*'] }] },
        tool_context: { layer: CREDENTIAL },
      });
    expect({ status: minted.status, body: minted.body }).toMatchObject({
      status: 201,
    });
    const session = await openDelayed();
    const res = await authenticatedTestClient(minted.body.token)
      .post(`/api/v1/sessions/${session.id}/messages`)
      .send({ message: 'hello' });
    expect(res.status).toBe(201);
    expect(JSON.stringify(await items())).not.toContain(CREDENTIAL);

    await drain(DUE);
    const row = await db.Session.findOne({ where: { publicId: session.id } });
    const generation = await db.Generation.findOne({
      where: { sessionId: row!.id as number },
    });
    expect(generation!.authority).toMatchObject({
      tool_context: { layer: CREDENTIAL },
    });
  });

  test('a refusal that may pass is asked again, and one that stands is kept as failed', async () => {
    const session = await openDelayed();
    await say(session, { message: 'hello' });
    const pause = (action: string) => {
      return asAdmin().post(`/api/v1/projects/${projectId}/${action}`).send({});
    };
    expect((await pause('pause')).status).toBe(200);
    await drain(DUE);
    expect((await items())[0]).toMatchObject({ failures: 1, failedAt: null });
    expect((await pause('resume')).status).toBe(200);
    await drain(DUE + LEASE_MS);
    expect(await generationsOf(session)).toHaveLength(1);

    const expired = await openDelayed();
    await say(expired, { message: 'hello' });
    await db.Session.update(
      { inactivityTtlSeconds: 1, lastActivityAt: new Date(0) },
      { where: { publicId: expired.id } }
    );
    await drain(DUE);
    const [failed] = await items();
    expect(failed.failedAt).not.toBeNull();
    expect(failed.error).toMatchObject({ code: 'SESSION_EXPIRED' });
    expect(failed.payload).toEqual({
      kind: 'delayed_turn',
      session_id: expired.id,
    });
  });

  test('one whose session is gone ends', async () => {
    const session = await openDelayed();
    await say(session, { message: 'bye' });
    const res = await asAdmin().delete(`/api/v1/sessions/${session.id}`);
    expect(res.status).toBe(204);
    expect(await items()).toHaveLength(0);
    expect(stub.completions).toHaveLength(0);
  });

  test('a worker killed before the model call leaves it to another', async () => {
    const session = await openDelayed();
    await say(session, { message: 'hello' });
    await claimAndDie(DUE);
    expect(await drain(DUE + LEASE_MS)).toBe(1);
    expect(await generationsOf(session)).toHaveLength(1);
    expect(stub.completions).toHaveLength(1);
  });

  test('a worker killed during the model call is not repeated', async () => {
    const held = gate();
    stub.reply(async () => {
      await held.opened;
      return textCompletion('Late.');
    });
    const session = await openDelayed();
    await say(session, { message: 'hello' });
    const dying = drain(DUE);
    await pollUntil({
      read: () => {
        return stub.completions.length;
      },
      done: (count) => {
        return count === 1;
      },
    });
    expect(await drain(DUE + LEASE_MS)).toBe(1);
    expect(await drain(RETRIES_MS)).toBe(0);
    const [item] = await items();
    expect(item.failedAt).not.toBeNull();
    held.open();
    await dying;
    expect(stub.completions).toHaveLength(1);
    expect(await generationsOf(session)).toHaveLength(1);
  });

  test('a busy session is waited for, not skipped', async () => {
    const session = await openDelayed();
    await say(session, { message: 'hello' });
    await db.Session.update(
      { generatingAt: new Date() },
      { where: { publicId: session.id } }
    );
    await drain(DUE);
    expect(stub.completions).toHaveLength(0);
    await db.Session.update(
      { generatingAt: null },
      { where: { publicId: session.id } }
    );
    await drain(DUE + LEASE_MS);
    expect(await generationsOf(session)).toHaveLength(1);
  });

  test('its events carry the causal chain its message arrived with', async () => {
    const session = await openDelayed();
    const headers = runWithCausationChain({
      chain: ['trg_one', 'trg_two'],
      fn: () => {
        return withOutboundToolHeaders({});
      },
    });
    const res = await asAdmin()
      .post(`/api/v1/sessions/${session.id}/messages`)
      .set(headers)
      .send({ message: 'hello' });
    expect(res.status).toBe(201);
    const [event] = await captureEvents({
      type: 'conversation_messages.generated',
      where: (seen) => {
        return seen.data.conversation_id === session.conversation_id;
      },
      action: () => {
        return drain(DUE);
      },
    });
    expect(event.causationChain).toEqual(['trg_one', 'trg_two']);
  });

  test('it runs under the authority its message was sent with', async () => {
    const key = await post('/api-keys', {
      name: 'turns',
      project_id: projectId,
    });
    const asKey = authenticatedTestClient(key.key);
    const now = await openSession({ auto_generate: true });
    const session = await openDelayed();
    for (const { id } of [now, session]) {
      const res = await asKey
        .post(`/api/v1/sessions/${id}/messages`)
        .send({ message: 'hello' });
      expect(res.status).toBe(201);
    }
    await drain(DUE);
    const authorityOf = async (publicId: string) => {
      const row = await db.Session.findOne({ where: { publicId } });
      const generation = await db.Generation.findOne({
        where: { sessionId: row!.id as number },
      });
      return {
        ...(generation!.authority as Record<string, unknown>),
        origin_session: null,
      };
    };
    expect(await authorityOf(session.id)).toEqual(await authorityOf(now.id));

    await say(session, { message: 'as another' });
    await db.QueueItem.destroy({ where: {}, truncate: true });
    await asKey
      .post(`/api/v1/sessions/${session.id}/messages`)
      .send({ message: 'again' });
    await asAdmin().delete(`/api/v1/api-keys/${key.id}`);
    await drain(DUE);
    expect(await generationsOf(session)).toHaveLength(1);
  });
});

describe("a delayed turn's tool_context", () => {
  const bag = { tool_context: { credential: CREDENTIAL } };

  const stored = async () => {
    return JSON.stringify(await items());
  };

  const sayWithBag = async () => {
    const session = await openDelayed();
    const said = await say(session, { message: 'hello', ...bag });
    expect(JSON.stringify(said)).not.toContain(CREDENTIAL);
    expect(await stored()).toContain('tool_context');
    expect(await stored()).not.toContain(CREDENTIAL);
    return session;
  };

  test('leaves the item once the turn starts, before the model answers', async () => {
    await sayWithBag();
    const held = gate();
    stub.reply(async () => {
      await held.opened;
      return textCompletion('Late.');
    });
    const running = drain(DUE);
    await pollUntil({
      read: () => {
        return stub.completions.length;
      },
      done: (count) => {
        return count === 1;
      },
    });
    const during = await items();
    held.open();
    await running;
    expect(during).toHaveLength(1);
    expect(during[0].payload).not.toHaveProperty('tool_context');
  });

  test.each([
    [
      'the session is closed',
      (id: string) => {
        return asAdmin()
          .patch(`/api/v1/sessions/${id}`)
          .send({ status: 'closed' });
      },
    ],
    [
      'the session is deleted',
      (id: string) => {
        return asAdmin().delete(`/api/v1/sessions/${id}`);
      },
    ],
    [
      'the session expires',
      (id: string) => {
        return db.Session.update(
          { inactivityTtlSeconds: 1, lastActivityAt: new Date(0) },
          { where: { publicId: id } }
        );
      },
    ],
  ])('is gone when %s before the turn', async (_name, end) => {
    const session = await sayWithBag();
    await end(session.id);
    await drain(DUE);
    expect(await stored()).not.toContain('tool_context');
    expect(stub.completions).toHaveLength(0);
  });

  test('one that cannot be read is named in no log or error, and is not kept', async () => {
    await sayWithBag();
    const [item] = await items();
    await item.update({
      payload: { ...item.payload, tool_context: encryptValue(CREDENTIAL) },
    });
    const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
    for (let hour = 1; hour <= sessionTurns.attempts; hour += 1) {
      await drain(DUE + hour * 3600 * 1000);
    }
    const [failed] = await items();
    expect(failed.failedAt).not.toBeNull();
    expect(failed.payload).not.toHaveProperty('tool_context');
    expect(JSON.stringify(failed)).not.toContain(CREDENTIAL);
    expect(logged).toHaveBeenCalled();
    expect(JSON.stringify(logged.mock.calls)).not.toContain(CREDENTIAL);
  });
});

describe('the turn after an approval', () => {
  /** A session turn that proposed a refund a person must approve. */
  const propose = async (args: object = {}) => {
    const session = await openSession(args);
    stub.reply(
      toolCallCompletion([
        {
          id: 'call_refund',
          name: 'refund_order',
          args: { order_id: '7', approval_reasoning: 'asked' },
        },
      ]),
      textCompletion('Waiting for sign-off.')
    );
    await say(session, { message: 'Refund order 7' });
    if (!('auto_generate' in args)) {
      await post(`/sessions/${session.id}/generate?wait=true`, {}, 200);
    }
    const pending = await asAdmin()
      .get('/api/v1/decisions')
      .query({ project_id: projectId, status: 'pending' });
    expect(pending.body.data).toHaveLength(1);
    stub.reply(textCompletion('All set.'));
    stub.completions.length = 0;
    return { session, decisionId: pending.body.data[0].id as string };
  };

  const answer = (args: {
    id: string;
    approved: boolean;
    reason?: string;
    tool_context?: object;
  }) => {
    const { id, ...rest } = args;
    return post(`/decisions/${id}/answer`, approvalAnswer(rest), 200);
  };

  /** Runs every item due, the ones each leaves included. */
  const drainAll = async (ms = 0) => {
    while ((await drain(ms)) > 0);
  };

  test.each([{}, { auto_generate: true }])(
    'a process killed once the answer settled leaves one call and one turn: %j',
    async (args) => {
      const { session, decisionId } = await propose(args);
      await answer({ id: decisionId, approved: true });
      expect(refunds()).toHaveLength(0);
      expect(await items()).toHaveLength(1);

      await claimAndDie();
      await drainAll(LEASE_MS);
      expect(refunds()).toHaveLength(1);
      expect(stub.completions).toHaveLength(1);
      expect((await texts(session)).at(-1)).toBe('All set.');
      expect(await items()).toHaveLength(0);
    }
  );

  test('a rejection is told once, whichever step a worker dies at', async () => {
    const { session, decisionId } = await propose();
    await answer({ id: decisionId, approved: false, reason: 'over limit' });
    await claimAndDie();
    expect(await drain(LEASE_MS)).toBe(1);
    await claimAndDie();
    await drainAll(2 * LEASE_MS);
    expect(refunds()).toHaveLength(0);
    expect(stub.completions).toHaveLength(1);
    const told = (await texts(session)).filter((text) => {
      return text.includes('over limit');
    });
    expect(told).toHaveLength(1);
  });

  /** The continuation a rejection leaves, its payload as `edit` stores it. */
  const storedContinuation = async (
    edit: (payload: Record<string, unknown>) => Record<string, unknown>
  ) => {
    const { session, decisionId } = await propose();
    await answer({ id: decisionId, approved: false, reason: 'over limit' });
    expect(await drain()).toBe(1);
    const [item] = await items();
    expect(item.payload.kind).toBe('continuation_turn');
    await item.update({ payload: edit(item.payload) });
    return session;
  };

  test("a continuation of the previous release's shape, its text alone, is told", async () => {
    const session = await storedContinuation(({ outcome: _, ...rest }) => {
      return rest;
    });
    await drainAll();
    expect(stub.completions).toHaveLength(1);
    expect(JSON.stringify(stub.completions[0].body)).toContain('over limit');
    expect((await texts(session)).at(-1)).toBe('All set.');
    expect(await items()).toHaveLength(0);
  });

  test('a continuation whose outcome names no call runs no turn', async () => {
    await storedContinuation((payload) => {
      return {
        ...payload,
        outcome: encryptValue(JSON.stringify({ result: {} })),
      };
    });
    await drainAll();
    expect(stub.completions).toHaveLength(0);
    expect(await items()).toHaveLength(1);
  });

  test('a call that may have run is not run again: the turn says so', async () => {
    const held = gate();
    refund = async () => {
      await held.opened;
      return { body: { refunded: true } };
    };
    const { session, decisionId } = await propose();
    await answer({ id: decisionId, approved: true });
    const dying = drain();
    await pollUntil({
      read: () => {
        return refunds().length;
      },
      done: (count) => {
        return count === 1;
      },
    });
    await drainAll(LEASE_MS);
    held.open();
    await dying;
    await drainAll(LEASE_MS);

    expect(refunds()).toHaveLength(1);
    expect(stub.completions).toHaveLength(1);
    const told = (await texts(session)).filter((text) => {
      return text.includes(decisionId);
    });
    expect(told).toHaveLength(1);
    expect(told[0]).toContain('may or may not have taken effect');
    expect(told[0]).not.toContain('refunded');
  });

  const pendingId = async () => {
    const res = await asAdmin()
      .get('/api/v1/decisions')
      .query({ project_id: projectId, status: 'pending' });
    return res.body.data.map((decision: { id: string }) => {
      return decision.id;
    }) as string[];
  };

  test('the first of two approvals asks the second, whose answer runs the call', async () => {
    const { decisionId } = await propose({ agent_id: chainedAgentId });
    await answer({ id: decisionId, approved: true });
    await claimAndDie();
    await drainAll(LEASE_MS);
    expect(refunds()).toHaveLength(0);
    expect(stub.completions).toHaveLength(0);

    const [second] = await pendingId();
    await answer({ id: second, approved: true });
    await drainAll();
    expect(refunds()).toHaveLength(1);
    expect(stub.completions).toHaveLength(1);
  });

  test('a second approval interrupted before it was asked is stated', async () => {
    const { session, decisionId } = await propose({ agent_id: chainedAgentId });
    await answer({ id: decisionId, approved: true });
    await startEffect({ queue: sessionTurns, item: await claimAndDie() });
    await drainAll(LEASE_MS);
    expect(await pendingId()).toEqual([]);
    expect(refunds()).toHaveLength(0);
    expect((await texts(session)).join()).toContain(
      `Decision ${decisionId} settled.`
    );
  });

  test('one interrupted after it was asked says nothing: the second decides', async () => {
    const { session, decisionId } = await propose({ agent_id: chainedAgentId });
    await answer({ id: decisionId, approved: true });
    const [{ publicId, thread, payload }] = await items();
    await drainAll();
    await db.QueueItem.create({
      publicId,
      queue: sessionTurns.name,
      thread,
      payload,
      claimedAt: new Date(0),
      leaseExpiresAt: new Date(0),
      effectStartedAt: new Date(0),
      attempts: 1,
    });
    await drainAll();
    expect(stub.completions).toHaveLength(0);
    expect((await texts(session)).join()).not.toContain(decisionId);

    const [second] = await pendingId();
    await answer({ id: second, approved: false, reason: 'no' });
    await drainAll();
    expect(refunds()).toHaveLength(0);
    expect(stub.completions).toHaveLength(1);
  });

  test("the answer's tool_context is stored encrypted, and only while its work waits", async () => {
    const { decisionId } = await propose();
    await answer({
      id: decisionId,
      approved: true,
      tool_context: { credential: CREDENTIAL },
    });
    const read = await asAdmin().get(`/api/v1/decisions/${decisionId}`);
    expect(JSON.stringify(read.body)).not.toContain(CREDENTIAL);
    const stored = JSON.stringify(await items());
    expect(stored).not.toContain(CREDENTIAL);
    expect(stored).toContain('tool_context');
    await drainAll();
    expect(refunds()[0].headers['x-naturali-engine-context-credential']).toBe(
      CREDENTIAL
    );
    expect(await items()).toHaveLength(0);
  });

  test("a tool's output waits for its turn encrypted", async () => {
    const OUTPUT = secretSentinel({ label: 'output' });
    refund = () => {
      return { body: { receipt: OUTPUT } };
    };
    const { session, decisionId } = await propose();
    await answer({ id: decisionId, approved: true });
    expect(await drain()).toBe(1);
    const waiting = await items();
    expect(waiting).toHaveLength(1);
    expect(JSON.stringify(waiting)).not.toContain(OUTPUT);
    await drainAll();
    expect((await texts(session)).join()).toContain(OUTPUT);
  });

  test('an item kept as failed keeps no tool_context', async () => {
    const { session, decisionId } = await propose();
    await answer({
      id: decisionId,
      approved: false,
      reason: 'no',
      tool_context: { credential: CREDENTIAL },
    });
    await drain();
    await db.Session.update(
      { generatingAt: later(RETRIES_MS) },
      { where: { publicId: session.id } }
    );
    for (let hour = 1; hour <= sessionTurns.attempts; hour += 1) {
      await drain(hour * 3600 * 1000);
    }
    const [failed] = await items();
    expect(failed.failedAt).not.toBeNull();
    expect(failed.payload).not.toHaveProperty('tool_context');
    expect(failed.payload).not.toHaveProperty('message');
    await holdsThroughout({
      read: () => {
        return stub.completions.length;
      },
      check: (count) => {
        expect(count).toBe(0);
      },
    });
  });
});

describe("the turn after a person's answer", () => {
  test('a process killed once the answer settled leaves one turn', async () => {
    const session = await openSession();
    await say(session, { message: 'hello' });
    await post(`/sessions/${session.id}/generate?wait=true`, {}, 200);
    stub.completions.length = 0;
    const [{ id: generationId }] = await generationsOf(session);
    const decision = await createInlineDecision({
      projectId: projectDbId,
      answerer: { type: 'person' },
      questions: [
        {
          name: 'go',
          type: 'value',
          instructions: 'Shall I go on?',
          schema: { type: 'string' },
        },
      ],
      input: 'The order is ready.',
      wait: false,
      onStepRefusal: 'record',
      authority: null,
      source: 'decider',
      askedBy: generationId as string,
    });
    await post(
      `/decisions/${decision.id}/answer`,
      { answers: [{ name: 'go', value: 'yes, go on' }] },
      200
    );
    await claimAndDie();
    while ((await drain(LEASE_MS)) > 0);
    expect(stub.completions).toHaveLength(1);
    expect((await texts(session)).at(-1)).toBe('Done.');
  });
});
