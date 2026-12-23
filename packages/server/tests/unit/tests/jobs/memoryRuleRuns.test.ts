import { db } from 'src/db';
import { droppedEventCount } from 'src/lib/eventDrops';
import { eventQueueOf } from 'src/lib/eventOutbox';
import { memoryRuleRuns } from 'src/lib/memoryRuleQueue';
import {
  claimItems,
  drainQueue,
  enqueue,
  type Queue,
  startEffect,
} from 'src/lib/queue';

import { testGrant } from '../../fixtures/bootstrap';
import {
  type ChatCompletionStub,
  startChatCompletionStub,
} from '../../fixtures/chatCompletionStub';
import { pollUntil } from '../../fixtures/poll';
import { secretSentinel } from '../../fixtures/secretSentinel';
import { authenticatedTestClient, loginAs, testClient } from '../../testClient';

/**
 * What a memory rule's run survives. `EVENT_WORKER_DISABLED` keeps the process
 * that ran the turn from running what it stores, as one killed after its commit
 * would; `drainQueue` is then another process's worker. A worker killed holding
 * an item is written rather than caused: a claim nobody renews.
 */

const EXTRACTOR_MARKER = 'Respond with a JSON array of strings';
const HANDLER_MARKER = 'Respond with JSON of the shape';

const REPLY = secretSentinel({ label: 'reply' });
const FACT = secretSentinel({ label: 'fact' });

const events = eventQueueOf('memory_rules');

type Outcome = {
  candidates: number;
  created: number;
  superseded: number;
  skipped: number;
  error?: { code: string; message: string };
};

describe('Queued memory rule runs', () => {
  let adminToken: string;
  let stub: ChatCompletionStub;
  /** What the rules' model answers, by a text its request carries. */
  let answers: Array<{ when: string; facts: string[] }> = [];
  let seq = 0;

  const asAdmin = () => {
    return authenticatedTestClient(adminToken);
  };

  const create = async (path: string, body: Record<string, unknown>) => {
    const res = await asAdmin().post(`/api/v1/${path}`).send(body);
    expect(res.status).toBe(201);
    return res.body as { id: string };
  };

  const ruleCalls = () => {
    return stub.requests
      .map((request) => {
        return JSON.stringify(request.messages);
      })
      .filter((text) => {
        return text.includes(EXTRACTOR_MARKER) || text.includes(HANDLER_MARKER);
      });
  };

  const setup = async (args: { agent?: Record<string, unknown> } = {}) => {
    seq += 1;
    const { id: projectId } = await create('projects', {
      name: `Rule Runs ${seq}`,
    });
    const provider = await create('ai-providers', {
      project_id: projectId,
      name: `rule-runs-${seq}`,
      provider: 'ollama',
      default_model: 'stub-model',
      base_url: stub.baseUrl,
    });
    const newAgent = async (body: Record<string, unknown> = {}) => {
      seq += 1;
      const agent = await create('agents', {
        project_id: projectId,
        ai_provider_id: provider.id,
        name: `rule-runs-agent-${seq}`,
        ...body,
      });
      return agent.id;
    };
    const agentId = await newAgent(args.agent);
    const newStore = async () => {
      seq += 1;
      const store = await create('memory-stores', {
        project_id: projectId,
        name: `rule-runs-store-${seq}`,
      });
      return store.id;
    };
    const storeId = await newStore();
    const newRule = async (body: Record<string, unknown> = {}) => {
      const rule = await create('memory-rules', {
        policy_ids: await testGrant({ token: adminToken }),
        memory_store_id: storeId,
        on: 'generations.completed',
        source_agent_ids: [agentId],
        ...body,
      });
      return rule.id;
    };
    return { projectId, agentId, storeId, newAgent, newStore, newRule };
  };

  const turn = async (args: { agentId: string; message?: string }) => {
    const res = await asAdmin()
      .post(`/api/v1/agents/${args.agentId}/generate?wait=true`)
      .send({ messages: [{ role: 'user', content: args.message ?? 'Hi.' }] });
    expect(res.status).toBe(200);
    return res.body.id as string;
  };

  const conversationTurn = async (args: {
    projectId: string;
    agentId: string;
    actorId?: string;
    message: string;
  }) => {
    const conversation = await create('conversations', {
      project_id: args.projectId,
      actor_id: args.actorId,
    });
    await create(`conversations/${conversation.id}/messages`, {
      role: 'user',
      message: args.message,
    });
    const res = await asAdmin()
      .post(`/api/v1/conversations/${conversation.id}/generate?wait=true`)
      .send({ agent_id: args.agentId });
    expect(res.status).toBe(200);
    return res.body.generation_id as string;
  };

  const extractionOf = async (generationId: string) => {
    const res = await asAdmin().get(`/api/v1/generations/${generationId}`);
    expect(res.status).toBe(200);
    return res.body.extraction as Record<string, Outcome> | null;
  };

  /** Every write to the store, oldest first: a repeated one is a row more. */
  const writesTo = async (storeId: string) => {
    const res = await asAdmin().get(
      `/api/v1/memory-stores/${storeId}/assertions`
    );
    expect(res.status).toBe(200);
    const writes = res.body.data as Array<{ content: string }>;
    return writes.reverse().map(({ content }) => {
      return content;
    });
  };

  const itemsOf = (queue: Queue) => {
    return db.QueueItem.findAll({
      where: { queue: queue.name },
      order: [['id', 'ASC']],
    });
  };

  const drain = async (args: { queue: Queue; now?: Date }) => {
    while ((await drainQueue(args)) > 0);
  };

  /** Another process's worker, until no rule is left to run. */
  const drainAll = async (args: { now?: Date } = {}) => {
    await drain({ queue: events, ...args });
    await drain({ queue: memoryRuleRuns, ...args });
  };

  /** Past any retry's wait. */
  const later = (minutes = 5) => {
    return new Date(Date.now() + minutes * 60_000);
  };

  /** Takes the queue's due items as a worker that then dies. */
  const dieHolding = async (args: {
    queue: Queue;
    after?: (item: Awaited<ReturnType<typeof claimItems>>[number]) => unknown;
  }) => {
    const [item, ...others] = await claimItems({
      queue: args.queue,
      limit: 5,
    });
    expect(others).toHaveLength(0);
    await args.after?.(item);
    return {
      lapse: async () => {
        await db.QueueItem.update(
          { leaseExpiresAt: new Date(0) },
          { where: { id: item.id } }
        );
      },
    };
  };

  beforeAll(async () => {
    stub = await startChatCompletionStub({
      reply: ({ messages }) => {
        const text = JSON.stringify(messages);
        const facts =
          answers.find(({ when }) => {
            return text.includes(when);
          })?.facts ?? [];
        if (text.includes(EXTRACTOR_MARKER)) {
          return { content: JSON.stringify(facts) };
        }
        if (text.includes(HANDLER_MARKER)) {
          const items = facts.map((content) => {
            return { content };
          });
          return { content: JSON.stringify({ facts: items }) };
        }
        return { content: REPLY };
      },
    });
    await testClient
      .post('/api/v1/users/bootstrap')
      .send({ username: 'rulerunsadmin', password: 'supersecret' });
    adminToken = await loginAs('rulerunsadmin', 'supersecret');
  });

  afterAll(async () => {
    await stub.close();
  });

  beforeEach(async () => {
    process.env.EVENT_WORKER_DISABLED = 'true';
    await db.QueueItem.destroy({ where: {} });
    stub.requests.length = 0;
    answers = [{ when: '', facts: [FACT, 'A second fact'] }];
  });

  afterEach(() => {
    delete process.env.EVENT_WORKER_DISABLED;
    jest.restoreAllMocks();
  });

  const BOTH_WRITTEN = { candidates: 2, created: 1, superseded: 0, skipped: 1 };

  describe('a worker killed at each step', () => {
    test('after the turn: another one runs each rule once', async () => {
      const { agentId, newRule, newStore, storeId } = await setup();
      const first = await newRule();
      const otherStore = await newStore();
      const second = await newRule({ memory_store_id: otherStore });
      const generationId = await turn({ agentId });
      expect(ruleCalls()).toHaveLength(0);

      await drain({ queue: events });
      const runs = await itemsOf(memoryRuleRuns);
      expect(
        runs.map(({ payload }) => {
          return payload.rule_id;
        })
      ).toEqual([first, second]);
      expect(await itemsOf(events)).toHaveLength(0);

      await drainAll();
      expect(ruleCalls()).toHaveLength(2);
      expect(await extractionOf(generationId)).toEqual({
        [first]: BOTH_WRITTEN,
        [second]: BOTH_WRITTEN,
      });
      expect(await writesTo(storeId)).toEqual([FACT, 'A second fact']);
      expect(await writesTo(otherStore)).toEqual([FACT, 'A second fact']);
      expect(await itemsOf(memoryRuleRuns)).toHaveLength(0);
    });

    test('holding the event: its rules are handed out once', async () => {
      const { agentId, newRule } = await setup();
      await newRule();
      await turn({ agentId });
      const dead = await dieHolding({ queue: events });
      await drainAll();
      expect(ruleCalls()).toHaveLength(0);

      await dead.lapse();
      await drain({ queue: events });
      expect(await itemsOf(memoryRuleRuns)).toHaveLength(1);
      await drainAll();
      expect(ruleCalls()).toHaveLength(1);
    });

    test('before the handler is called: the rule runs once', async () => {
      const { agentId, newRule, storeId } = await setup();
      const ruleId = await newRule();
      const generationId = await turn({ agentId });
      await drain({ queue: events });
      const dead = await dieHolding({ queue: memoryRuleRuns });
      await dead.lapse();

      await drainAll();
      expect(ruleCalls()).toHaveLength(1);
      expect(await extractionOf(generationId)).toEqual({
        [ruleId]: BOTH_WRITTEN,
      });
      expect(await writesTo(storeId)).toHaveLength(2);
    });

    test('once the handler may have been called: it is not called again, and the turn says so', async () => {
      const { agentId, newRule, storeId } = await setup();
      const ruleId = await newRule();
      const generationId = await turn({ agentId });
      await drain({ queue: events });
      const dead = await dieHolding({
        queue: memoryRuleRuns,
        after: (item) => {
          return startEffect({ queue: memoryRuleRuns, item });
        },
      });
      await dead.lapse();
      const dropped = droppedEventCount({ stage: 'memory_rule_dispatch' });

      await drainAll();
      expect(ruleCalls()).toHaveLength(0);
      expect(await writesTo(storeId)).toEqual([]);
      expect(await extractionOf(generationId)).toEqual({
        [ruleId]: {
          candidates: 0,
          created: 0,
          superseded: 0,
          skipped: 0,
          error: {
            code: 'MEMORY_RULE_INTERRUPTED',
            message: expect.stringContaining('It was not called again.'),
          },
        },
      });
      expect(droppedEventCount({ stage: 'memory_rule_dispatch' })).toBe(
        dropped + 1
      );
      const [failed] = await itemsOf(memoryRuleRuns);
      expect(failed.failedAt).not.toBeNull();
      expect(failed.payload).toEqual({
        step: 'handler',
        event: 'generations.completed',
        generation_id: generationId,
        rule_id: ruleId,
      });
    });

    test('once the answer is recorded: it is written without asking again', async () => {
      const { agentId, newRule, storeId } = await setup();
      const ruleId = await newRule();
      const generationId = await turn({ agentId });
      await drain({ queue: events });
      expect(await drainQueue({ queue: memoryRuleRuns })).toBe(1);
      expect(await writesTo(storeId)).toEqual([]);
      const dead = await dieHolding({ queue: memoryRuleRuns });
      await dead.lapse();

      await drainAll();
      expect(ruleCalls()).toHaveLength(1);
      expect(await writesTo(storeId)).toEqual([FACT, 'A second fact']);
      expect(await extractionOf(generationId)).toEqual({
        [ruleId]: BOTH_WRITTEN,
      });
    });

    test('between two facts: the first is not written again', async () => {
      const { agentId, newRule, storeId } = await setup();
      const ruleId = await newRule();
      const generationId = await turn({ agentId });
      await drain({ queue: events });
      await drainQueue({ queue: memoryRuleRuns });
      const original = db.MemoryAssertion.create.bind(db.MemoryAssertion);
      // Sanctioned force-failure stub: the second fact's write rejects once.
      jest
        .spyOn(db.MemoryAssertion, 'create')
        .mockImplementationOnce(original)
        .mockRejectedValueOnce(new Error('database unavailable'));

      await drainQueue({ queue: memoryRuleRuns });
      expect(await writesTo(storeId)).toEqual([FACT]);

      await drainAll({ now: later() });
      expect(ruleCalls()).toHaveLength(1);
      expect(await writesTo(storeId)).toEqual([FACT, 'A second fact']);
      expect(await extractionOf(generationId)).toEqual({
        [ruleId]: BOTH_WRITTEN,
      });
    });

    test('a worker that lost its item writes no fact', async () => {
      const { agentId, newRule, storeId } = await setup();
      await newRule();
      await turn({ agentId });
      await drain({ queue: events });
      await drainQueue({ queue: memoryRuleRuns });
      const original = db.MemoryAssertion.create.bind(db.MemoryAssertion);
      // Another worker claims the item while this one writes its first fact.
      jest
        .spyOn(db.MemoryAssertion, 'create')
        .mockImplementationOnce(async (values, options) => {
          await db.QueueItem.increment('attempts', {
            where: { queue: memoryRuleRuns.name },
          });
          return original(values, options);
        });

      await drainQueue({ queue: memoryRuleRuns });
      expect(await writesTo(storeId)).toEqual([]);

      await db.QueueItem.update(
        { leaseExpiresAt: new Date(0) },
        { where: { queue: memoryRuleRuns.name } }
      );
      await drainAll();
      expect(await writesTo(storeId)).toEqual([FACT, 'A second fact']);
    });
  });

  describe('a rule whose attempts end', () => {
    test('is recorded beside the counts it reached', async () => {
      const { agentId, newRule, storeId } = await setup();
      const ruleId = await newRule();
      const generationId = await turn({ agentId });
      await drain({ queue: events });
      await drainQueue({ queue: memoryRuleRuns });
      const original = db.MemoryAssertion.create.bind(db.MemoryAssertion);
      // Sanctioned force-failure stub: every write past the first rejects.
      jest
        .spyOn(db.MemoryAssertion, 'create')
        .mockRejectedValue(new Error('database unavailable'))
        .mockImplementationOnce(original);

      for (let n = 1; n <= memoryRuleRuns.attempts; n += 1) {
        await drainQueue({ queue: memoryRuleRuns, now: later(n * 5) });
      }

      expect(ruleCalls()).toHaveLength(1);
      expect(await writesTo(storeId)).toEqual([FACT]);
      expect(await extractionOf(generationId)).toEqual({
        [ruleId]: {
          candidates: 2,
          created: 1,
          superseded: 0,
          skipped: 0,
          error: { code: 'INTERNAL_ERROR', message: 'Internal Server Error' },
        },
      });
      const [failed] = await itemsOf(memoryRuleRuns);
      expect(failed.failedAt).not.toBeNull();
      expect(Object.keys(failed.payload).sort()).toEqual([
        'event',
        'generation_id',
        'rule_id',
        'step',
      ]);
    });

    test('states a worker that stopped every time', async () => {
      const { agentId, newRule } = await setup();
      const ruleId = await newRule();
      const generationId = await turn({ agentId });
      await drain({ queue: events });
      const dead = await dieHolding({ queue: memoryRuleRuns });
      await db.QueueItem.update(
        { failures: memoryRuleRuns.attempts - 1 },
        { where: { queue: memoryRuleRuns.name } }
      );
      await dead.lapse();

      await drainAll();
      expect(ruleCalls()).toHaveLength(0);
      expect((await extractionOf(generationId))?.[ruleId].error).toEqual({
        code: 'MEMORY_RULE_INTERRUPTED',
        message: 'The worker running the rule stopped at every attempt.',
      });
    });

    test("states a message rule's failure on the turn too", async () => {
      const scope = await setup();
      const ruleId = await scope.newRule({
        on: 'conversation_messages.generated',
        agent_id: await scope.newAgent(),
      });
      const generationId = await conversationTurn({
        ...scope,
        message: 'Did it go through?',
      });
      await drain({ queue: events });
      const dead = await dieHolding({
        queue: memoryRuleRuns,
        after: (item) => {
          return startEffect({ queue: memoryRuleRuns, item });
        },
      });
      await dead.lapse();

      await drainAll();
      expect((await extractionOf(generationId))?.[ruleId].error?.code).toBe(
        'MEMORY_RULE_INTERRUPTED'
      );
    });
  });

  test('two turns of one owner write their facts in order', async () => {
    const scope = await setup();
    await scope.newRule();
    const actor = await create('actors', {
      project_id: scope.projectId,
      name: 'Owner',
    });
    answers = [
      { when: 'turn-one', facts: ['From turn one'] },
      { when: 'turn-two', facts: ['From turn two'] },
    ];
    const owned = { ...scope, actorId: actor.id };
    await conversationTurn({ ...owned, message: 'turn-one' });
    const event = await dieHolding({ queue: events });
    await conversationTurn({ ...owned, message: 'turn-two' });

    // Another conversation of the owner waits behind the first one's event…
    await drainAll();
    expect(ruleCalls()).toHaveLength(0);
    await event.lapse();
    await drain({ queue: events });

    // …and behind its run, whichever step holds it.
    const run = await dieHolding({ queue: memoryRuleRuns });
    await drainAll();
    expect(ruleCalls()).toHaveLength(0);
    await run.lapse();
    await drainAll();

    expect(await writesTo(scope.storeId)).toEqual([
      'From turn one',
      'From turn two',
    ]);
  });

  test('an event the previous release ran, and did not end, runs nothing again', async () => {
    const { agentId, newRule } = await setup();
    await newRule();
    await turn({ agentId });
    const [event] = await itemsOf(events);
    await drainAll();
    expect(ruleCalls()).toHaveLength(1);

    await enqueue({ queue: events, payload: event.payload });
    await drainAll();
    expect(ruleCalls()).toHaveLength(1);
  });

  test('a rule deleted or disabled before its run is not run', async () => {
    const { agentId, newRule, newStore } = await setup();
    const deleted = await newRule();
    const disabled = await newRule({ memory_store_id: await newStore() });
    const generationId = await turn({ agentId });
    await drain({ queue: events });
    const gone = await asAdmin().delete(`/api/v1/memory-rules/${deleted}`);
    expect(gone.status).toBe(204);
    const off = await asAdmin()
      .patch(`/api/v1/memory-rules/${disabled}`)
      .send({ enabled: false });
    expect(off.status).toBe(200);

    await drainAll();
    expect(ruleCalls()).toHaveLength(0);
    expect(await extractionOf(generationId)).toBeNull();
    expect(await itemsOf(memoryRuleRuns)).toHaveLength(0);
  });

  describe('what a run holds of the turn', () => {
    const stored: string[] = [];
    const record = (rows: Array<InstanceType<(typeof db)['QueueItem']>>) => {
      for (const { payload, queue } of rows) {
        if (queue === memoryRuleRuns.name) stored.push(JSON.stringify(payload));
      }
    };

    beforeEach(() => {
      stored.length = 0;
      db.QueueItem.addHook('afterBulkCreate', 'memoryRuleRuns', record);
    });

    afterEach(() => {
      db.QueueItem.removeHook('afterBulkCreate', 'memoryRuleRuns');
    });

    test('is sealed at every step', async () => {
      const { agentId, newRule } = await setup();
      await newRule();
      await turn({ agentId });
      await drainAll();

      expect(ruleCalls()[0]).toContain(REPLY);
      expect(stored).toHaveLength(2);
      expect(stored.join()).not.toContain(REPLY);
      expect(stored.join()).not.toContain(FACT);
    });

    test.each([
      { step: 'the reply', handled: false },
      { step: 'the answer', handled: true },
    ])('a purge of the generation takes $step with it', async ({ handled }) => {
      const { agentId, newRule, storeId } = await setup();
      await newRule();
      const generationId = await turn({ agentId });
      await drain({ queue: events });
      if (handled) await drainQueue({ queue: memoryRuleRuns });
      expect(await itemsOf(memoryRuleRuns)).toHaveLength(1);

      const purged = await asAdmin().delete(
        `/api/v1/generations/${generationId}/content`
      );
      expect(purged.status).toBe(200);
      expect(await itemsOf(memoryRuleRuns)).toHaveLength(0);
      await drainAll();
      expect(await writesTo(storeId)).toEqual([]);
    });

    test('a purge of the trace takes it, and an event still waiting leaves none', async () => {
      const { agentId, newRule } = await setup();
      await newRule();
      const purgeTraceOf = async (generationId: string) => {
        const generation = await asAdmin().get(
          `/api/v1/generations/${generationId}`
        );
        const purged = await asAdmin().delete(
          `/api/v1/traces/${generation.body.trace_id}/content`
        );
        expect(purged.status).toBe(200);
      };
      const handedOut = await turn({ agentId });
      await drain({ queue: events });
      await purgeTraceOf(handedOut);
      expect(await itemsOf(memoryRuleRuns)).toHaveLength(0);

      await purgeTraceOf(await turn({ agentId }));
      await drainAll();
      expect(await itemsOf(events)).toHaveLength(0);
      expect(ruleCalls()).toHaveLength(0);
    });

    test('a purge while the handler runs leaves no answer', async () => {
      const { agentId, newRule } = await setup();
      const ruleId = await newRule();
      const generationId = await turn({ agentId });
      await drain({ queue: events });
      const original = db.QueueItem.update.bind(db.QueueItem);
      // The purge lands right after the run marked its handler started.
      jest
        .spyOn(db.QueueItem, 'update')
        .mockImplementation(async (values, options) => {
          const result = await original(values, options);
          if ('effectStartedAt' in values) {
            await asAdmin().delete(
              `/api/v1/generations/${generationId}/content`
            );
          }
          return result;
        });

      await drainAll();
      expect(ruleCalls()).toHaveLength(1);
      expect(stored).toHaveLength(1);
      expect(await itemsOf(memoryRuleRuns)).toHaveLength(0);
      expect(await extractionOf(generationId)).toBeNull();
      expect(ruleId).toBeDefined();
    });

    test('a zero-retention turn leaves no answer, whichever event its rule reads', async () => {
      const scope = await setup({ agent: { trace_content_mode: 'none' } });
      await scope.newRule();
      const messageStore = await scope.newStore();
      await scope.newRule({
        memory_store_id: messageStore,
        on: 'conversation_messages.generated',
        agent_id: await scope.newAgent(),
      });
      await conversationTurn({ ...scope, message: 'Keep none of this.' });

      await drainAll();
      const written = await pollUntil({
        read: () => {
          return writesTo(scope.storeId);
        },
        done: (writes) => {
          return writes.length === 2;
        },
      });
      expect(written).toEqual([FACT, 'A second fact']);
      expect(await writesTo(messageStore)).toEqual([FACT, 'A second fact']);
      expect(stored).toEqual([]);
    });

    test('a zero-retention rule interrupted in its item is not asked again', async () => {
      const scope = await setup({ agent: { trace_content_mode: 'none' } });
      await scope.newRule({
        on: 'conversation_messages.generated',
        agent_id: await scope.newAgent(),
      });
      await conversationTurn({ ...scope, message: 'Keep none of this.' });
      const dead = await dieHolding({
        queue: events,
        after: (item) => {
          return startEffect({ queue: events, item });
        },
      });
      await dead.lapse();
      const dropped = droppedEventCount({ stage: 'event_dispatch' });

      await drainAll();
      expect(ruleCalls()).toHaveLength(0);
      expect(droppedEventCount({ stage: 'event_dispatch' })).toBe(dropped + 1);
    });

    test('goes with its project', async () => {
      const { agentId, newRule, projectId } = await setup();
      await newRule();
      await turn({ agentId });
      await drain({ queue: events });
      expect(await itemsOf(memoryRuleRuns)).toHaveLength(1);

      const deleted = await asAdmin().delete(
        `/api/v1/projects/${projectId}?force=true`
      );
      expect(deleted.status).toBe(204);
      expect(await itemsOf(memoryRuleRuns)).toHaveLength(0);
    });
  });
});
