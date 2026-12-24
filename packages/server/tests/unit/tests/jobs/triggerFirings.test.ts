import { signTimestampedWebhookPayload } from '@ttoss/auth-core';
import { db } from 'src/db';
import { withOutboundToolHeaders } from 'src/lib/causationHeader';
import { emitEvents } from 'src/lib/eventBus';
import { runWithCausationChain } from 'src/lib/eventCausation';
import { asCustomEventName } from 'src/lib/naturaliEngineEvents';
import { claimItems, drainQueue, startEffect } from 'src/lib/queue';
import { triggerFirings } from 'src/lib/triggerFiringQueue';
import { targetRecordId } from 'src/lib/triggerFiringTargets';
import { fireDueTriggers } from 'src/lib/triggerScheduler';

import { testGrant } from '../../fixtures/bootstrap';
import {
  type ChatCompletionsStub,
  startChatCompletionsStub,
  textCompletion,
} from '../../fixtures/chatCompletionsStub';
import { pollFor } from '../../fixtures/poll';
import { secretSentinel } from '../../fixtures/secretSentinel';
import { authenticatedTestClient, loginAs, testClient } from '../../testClient';

/**
 * A trigger's firings as items of the `trigger_firings` queue. A killed worker
 * is one that claims an item and does nothing more: this process runs no item
 * on its own (`TRIGGER_WORKER_DISABLED`), and each drain is another worker.
 */
const CREDENTIAL = secretSentinel({ label: 'firing' });
const LAPSED = new Date('2020-01-01T00:00:00.000Z');
const HOUR_MS = 60 * 60 * 1000;
const EVENT = 'firings.tick';

type Firing = {
  id: string;
  status: string;
  source: string;
  input: Record<string, unknown> | null;
  result: Record<string, unknown> | null;
  error: { code: string; meta?: Record<string, unknown> } | null;
};

type Target = { type: string; id: string };

let stub: ChatCompletionsStub;
let token: string;
let projectId: string;
let policyIds: string[];
let agent: Target;
let tool: Target;
let orchestration: Target;
let evaluation: Target;
let seq = 0;

const asAdmin = () => {
  return authenticatedTestClient(token);
};

const post = async (path: string, body: object, status = 201) => {
  const res = await asAdmin().post(`/api/v1${path}`).send(body);
  expect({ status: res.status, body: res.body }).toMatchObject({ status });
  return res.body;
};

const items = () => {
  return db.QueueItem.findAll({
    where: { queue: triggerFirings.name },
    order: [['id', 'ASC']],
  });
};

const drain = (ms = 0) => {
  return drainQueue({
    queue: triggerFirings,
    now: new Date(Date.now() + ms),
  });
};

const lapseLease = async () => {
  await db.QueueItem.update(
    { leaseExpiresAt: LAPSED },
    { where: { queue: triggerFirings.name } }
  );
};

/** A worker that claims what is due and dies, its lease lapsed. */
const claimAndDie = async () => {
  const claimed = await claimItems({
    queue: triggerFirings,
    limit: 10,
    now: new Date(Date.now() + 60_000),
  });
  expect(claimed).toHaveLength(1);
  await lapseLease();
  return claimed[0];
};

const createTrigger = (type: string, target: Target, args: object = {}) => {
  seq += 1;
  return post('/triggers', {
    project_id: projectId,
    name: `firing-${seq}`,
    type,
    target_type: target.type,
    target_id: target.id,
    policy_ids: policyIds,
    ...args,
  });
};

const firingsOf = async (triggerId: string): Promise<Firing[]> => {
  const res = await asAdmin().get(
    `/api/v1/trigger-firings?trigger_id=${triggerId}`
  );
  expect(res.status).toBe(200);
  return res.body.data;
};

const onlyFiring = async (triggerId: string): Promise<Firing> => {
  const firings = await firingsOf(triggerId);
  expect(firings).toHaveLength(1);
  return firings[0];
};

const emit = async () => {
  const project = await db.Project.findOne({ where: { publicId: projectId } });
  await emitEvents({
    transaction: null,
    events: [
      {
        id: `evt_${seq}`,
        type: asCustomEventName({ name: EVENT }),
        projectId: project!.id as number,
        projectPublicId: projectId,
        resourceType: 'orchestration_run',
        resourceId: `run_${seq}`,
        name: `srn:project/${projectId}/orchestration/${orchestration.id}/orchestration_run/run_${seq}`,
        data: {},
        timestamp: new Date().toISOString(),
      },
    ],
  });
};

/** Fires a trigger of each source, answering its id once its firing is stored. */
const SOURCES: Record<string, (target: Target) => Promise<string>> = {
  schedule: async (target) => {
    const trigger = await createTrigger('schedule', target, {
      cron: '0 8 * * *',
      input: target.type === 'agent' ? { message: 'hi' } : undefined,
    });
    await fireDueTriggers({
      now: new Date(new Date(trigger.next_fire_at).getTime() + HOUR_MS),
    });
    return trigger.id;
  },
  webhook: async (target) => {
    const trigger = await createTrigger('webhook', target);
    const body = JSON.stringify({ message: 'hi' });
    const res = await testClient
      .post(`/hooks/triggers/${trigger.id}`)
      .set('Content-Type', 'application/json')
      .set(
        'X-Naturali-Engine-Signature',
        signTimestampedWebhookPayload({
          secret: trigger.secret,
          payload: body,
        })
      )
      .send(body);
    expect(res.status).toBe(202);
    expect(res.body.status).toBe('queued');
    return trigger.id;
  },
  event: async (target) => {
    const trigger = await createTrigger('event', target, { events: [EVENT] });
    await emit();
    await pollFor({
      read: items,
      pick: ([item]) => {
        return item;
      },
    });
    await db.Trigger.update(
      { active: true, events: ['firings.none'] },
      { where: { publicId: trigger.id } }
    );
    return trigger.id;
  },
};

/** A manual fire waits for its firing, so its request outlives the kill. */
const fireManually = async (target: Target, body: object = {}) => {
  const trigger = await createTrigger('manual', target);
  const response = asAdmin()
    .post(`/api/v1/triggers/${trigger.id}/fire`)
    .send(body)
    .then((res) => {
      return res;
    });
  await pollFor({
    read: items,
    pick: ([item]) => {
      return item;
    },
  });
  return { triggerId: trigger.id as string, response };
};

beforeAll(async () => {
  process.env.TRIGGER_WORKER_DISABLED = 'true';
  stub = await startChatCompletionsStub({
    routes: {
      '/act': () => {
        return { body: { done: true } };
      },
    },
  });
  await testClient
    .post('/api/v1/users/bootstrap')
    .send({ username: 'firingsadmin', password: 'supersecret' });
  token = await loginAs('firingsadmin', 'supersecret');
  projectId = (await post('/projects', { name: 'Firings' })).id;
  policyIds = await testGrant({ token });
  const provider = await post('/ai-providers', {
    project_id: projectId,
    name: 'Firings Provider',
    provider: 'ollama',
    default_model: 'stub-model',
    base_url: stub.baseUrl,
  });
  agent = {
    type: 'agent',
    id: (
      await post('/agents', {
        project_id: projectId,
        ai_provider_id: provider.id,
        name: 'Fired agent',
      })
    ).id,
  };
  tool = {
    type: 'tool',
    id: (
      await post('/tools', {
        project_id: projectId,
        name: 'act',
        type: 'http',
        description: 'Acts on the world.',
        parameters: { type: 'object', properties: {} },
        execute: { url: `${stub.baseUrl}/act`, method: 'POST' },
      })
    ).id,
  };
  orchestration = {
    type: 'orchestration',
    id: (
      await post('/orchestrations', {
        project_id: projectId,
        name: 'Fired run',
        nodes: [{ id: 'start', type: 'transform', expression: 42 }],
        edges: [],
      })
    ).id,
  };
  const dataset = await post('/datasets', {
    project_id: projectId,
    name: 'Fired dataset',
  });
  await post(`/datasets/${dataset.id}/items`, {
    input: [{ role: 'user', content: 'one' }],
  });
  evaluation = {
    type: 'eval',
    id: (
      await post('/evals', {
        project_id: projectId,
        policy_ids: policyIds,
        name: 'Fired eval',
        agent_id: agent.id,
        dataset_id: dataset.id,
        scorers: [{ type: 'contains', name: 'contains', value: 'Done' }],
      })
    ).id,
  };
});

beforeEach(async () => {
  await db.QueueItem.destroy({ where: {}, truncate: true });
  stub.reply(textCompletion('Done.'));
  stub.completions.length = 0;
  stub.routeRequests.length = 0;
});

afterAll(async () => {
  delete process.env.TRIGGER_WORKER_DISABLED;
  await stub.close();
});

describe.each(Object.keys(SOURCES))('a %s firing', (source) => {
  test('is stored with its item, and one start follows a killed worker', async () => {
    const triggerId = await SOURCES[source](tool);
    expect(await onlyFiring(triggerId)).toMatchObject({
      source,
      status: 'queued',
    });

    await claimAndDie();
    expect(stub.routeRequests).toHaveLength(0);
    await drain();

    const firing = await onlyFiring(triggerId);
    expect(firing.status).toBe('completed');
    expect(firing).not.toHaveProperty('attempts');
    expect(stub.routeRequests).toHaveLength(1);
    expect(await items()).toHaveLength(0);
  });

  test('is refused a second start once its tool was called', async () => {
    const triggerId = await SOURCES[source](tool);
    const item = await claimAndDie();
    await startEffect({ queue: triggerFirings, item });

    await drain();

    expect(await onlyFiring(triggerId)).toMatchObject({
      status: 'failed',
      error: { code: 'TRIGGER_FIRING_ABANDONED' },
    });
    expect(stub.routeRequests).toHaveLength(0);
  });
});

describe('a firing another worker takes over right before its start', () => {
  test('is started by that worker alone', async () => {
    const triggerId = await SOURCES.schedule(tool);
    // The write before the start: the item changes hands behind it.
    db.TriggerFiring.addHook('afterUpdate', 'takeOver', async () => {
      db.TriggerFiring.removeHook('afterUpdate', 'takeOver');
      await lapseLease();
      await claimItems({ queue: triggerFirings, limit: 1 });
      await lapseLease();
    });
    await drain();
    expect(stub.routeRequests).toHaveLength(0);
    expect((await onlyFiring(triggerId)).status).toBe('running');

    await drain();
    expect((await onlyFiring(triggerId)).status).toBe('completed');
    expect(stub.routeRequests).toHaveLength(1);
  });
});

describe('a manual firing', () => {
  test('answers its result though the first worker was killed', async () => {
    const { response, triggerId } = await fireManually(tool);
    await claimAndDie();
    await drain();

    const res = await response;
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'completed', source: 'manual' });
    expect(stub.routeRequests).toHaveLength(1);
    expect(await firingsOf(triggerId)).toHaveLength(1);
  });

  test('its tool_context waits sealed, and reaches the target', async () => {
    const { response } = await fireManually(tool, {
      tool_context: { api_key: CREDENTIAL },
    });
    const [item] = await items();
    expect(item.payload.tool_context).toEqual(expect.any(String));
    expect(JSON.stringify(item.payload)).not.toContain(CREDENTIAL);

    await drain();
    expect((await response).body.status).toBe('completed');
    expect(JSON.stringify(stub.routeRequests[0].headers)).toContain(CREDENTIAL);
  });

  test('its item keeps no tool_context from the start on', async () => {
    let during: unknown;
    const { response } = await fireManually(agent, {
      input: { message: 'hi' },
      tool_context: { api_key: CREDENTIAL },
    });
    stub.reply(async () => {
      during = (await items())[0].payload;
      return textCompletion('Done.');
    });
    await drain();
    expect((await response).body.status).toBe('completed');
    expect(during).toEqual({ firing_id: expect.any(String) });
  });
});

describe('a firing out of attempts', () => {
  test('ends as abandoned, its item keeping only its name', async () => {
    const { response } = await fireManually(tool, {
      tool_context: { api_key: CREDENTIAL },
    });
    for (let death = 0; death < triggerFirings.attempts; death += 1) {
      await claimAndDie();
    }
    await drain();

    const { body } = await response;
    expect(body).toMatchObject({
      status: 'failed',
      error: { code: 'TRIGGER_FIRING_ABANDONED' },
    });
    expect(body.error.meta).toEqual({ target_started: false });
    expect(stub.routeRequests).toHaveLength(0);
    const [item] = await items();
    expect(item.failedAt).not.toBeNull();
    expect(item.payload).toEqual({ firing_id: body.id });
  });
});

describe('a target recorded before the worker died', () => {
  /** Runs the firing, then leaves what a kill before its outcome leaves. */
  const killedAfterTheTarget = async (target: Target, marked: boolean) => {
    const triggerId = await SOURCES.schedule(target);
    const [{ payload }] = await items();
    await drain();
    const ran = await onlyFiring(triggerId);
    expect(ran.status).toBe('completed');
    expect(ran.result?.result_id).toBe(
      targetRecordId({ firingId: ran.id, targetType: target.type })
    );
    await db.TriggerFiring.update(
      { status: 'running', result: null, completedAt: null },
      { where: { publicId: ran.id } }
    );
    await db.QueueItem.create({
      queue: triggerFirings.name,
      groupKey: ran.id,
      payload,
      availableAt: LAPSED,
      claimedAt: LAPSED,
      leaseExpiresAt: LAPSED,
      effectStartedAt: marked ? LAPSED : null,
    });
    return { triggerId, ran };
  };

  test.each([
    ['agent', false],
    ['agent', true],
    ['orchestration', false],
    ['orchestration', true],
    ['eval', false],
  ])(
    'a %s is found, not started again (effect marked: %s)',
    async (type, marked) => {
      const target = { agent, orchestration, eval: evaluation }[type]!;
      const { ran, triggerId } = await killedAfterTheTarget(target, marked);
      stub.completions.length = 0;

      await drain();

      const found = await onlyFiring(triggerId);
      expect(found.status).toBe('completed');
      expect(found.result).toMatchObject({
        target_type: type,
        result_id: ran.result?.result_id,
      });
      if (type !== 'eval') {
        expect(found.result).toEqual(ran.result);
        expect(stub.completions).toHaveLength(0);
      }
      expect(await items()).toHaveLength(0);
    }
  );

  test('one still running is waited for', async () => {
    const { ran, triggerId } = await killedAfterTheTarget(agent, true);
    const where = { publicId: ran.result?.result_id as string };
    await db.Generation.update({ status: 'running' }, { where });

    await drain();
    expect((await onlyFiring(triggerId)).status).toBe('running');
    expect((await items())[0].failedAt).toBeNull();

    await db.Generation.update(
      {
        status: 'failed',
        error: { code: 'GENERATION_INTERRUPTED', message: 'It stopped.' },
      },
      { where }
    );
    await drain(HOUR_MS);
    expect(await onlyFiring(triggerId)).toMatchObject({
      status: 'failed',
      error: { code: 'GENERATION_INTERRUPTED' },
    });
  });
});

describe('the causal chain', () => {
  test('of a manual fire reaches its target through another worker', async () => {
    const trigger = await createTrigger('manual', tool);
    const headers = runWithCausationChain({
      chain: ['trg_one', 'trg_two'],
      fn: () => {
        return withOutboundToolHeaders({});
      },
    });
    const response = asAdmin()
      .post(`/api/v1/triggers/${trigger.id}/fire`)
      .set(headers)
      .send({})
      .then((res) => {
        return res;
      });
    await pollFor({
      read: items,
      pick: ([item]) => {
        return item;
      },
    });
    const row = await db.TriggerFiring.findOne({ order: [['id', 'DESC']] });
    expect(row?.causationChain).toEqual(['trg_one', 'trg_two']);
    await drain();
    expect((await response).body.status).toBe('completed');
    expect(Object.keys(stub.routeRequests[0].headers)).toContain(
      'x-naturali-engine-causation'
    );
  });
});

describe('a schedule', () => {
  test('whose firing cannot be stored stays due', async () => {
    const trigger = await createTrigger('schedule', tool, {
      cron: '0 8 * * *',
    });
    const now = new Date(new Date(trigger.next_fire_at).getTime() + HOUR_MS);
    // Sanctioned force-failure: what a lost database leaves of the write.
    const create = jest
      .spyOn(db.QueueItem, 'bulkCreate')
      .mockRejectedValueOnce(new Error('database is down'));
    await fireDueTriggers({ now });
    create.mockRestore();
    expect(await firingsOf(trigger.id)).toHaveLength(0);

    await fireDueTriggers({ now });
    await drain();
    expect((await onlyFiring(trigger.id)).status).toBe('completed');
  });
});
