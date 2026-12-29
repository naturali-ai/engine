import { db } from 'src/db';
import type {
  ChannelDefinition,
  SocketRefusal,
  SocketSession,
} from 'src/lib/channelDefinition';
import { channelRecords } from 'src/lib/channelRecords';
import { registerChannelKind } from 'src/lib/channelRegistry';
import { takeSocketLease } from 'src/lib/channelSocketLease';
import { openSocketSession } from 'src/lib/channelSocketSession';
import {
  createSocketWorker,
  startChannelSocketWorker,
} from 'src/lib/channelSocketWorker';

import {
  connectFixtureKinds,
  setupChannelProject,
} from '../../fixtures/channels/connectedKinds';
import { telegramChannel } from '../../fixtures/channels/telegramChannel';
import { holdsThroughout, pollUntil } from '../../fixtures/poll';

/**
 * Who holds a channel's socket, whatever its kind. Two workers here stand for
 * two processes: they share the database and nothing else.
 */

type Run = {
  session: SocketSession;
  end: (refusal?: SocketRefusal) => void;
  fail: (error: Error) => void;
};

const runs: Run[] = [];
const workers: Array<ReturnType<typeof createSocketWorker>> = [];

let kinds: ReturnType<typeof connectFixtureKinds>;
let removeKind: () => void;
let project: Awaited<ReturnType<typeof setupChannelProject>>;
let channelId: string;
let account = 40_000;

/** Telegram's fixture, on a socket whose every run the test ends itself. */
const socketKind = (): ChannelDefinition => {
  return {
    ...telegramChannel({
      call: kinds.call,
      webhookKey: 'key',
      webhookUrl: 'https://example.com/hooks',
    }),
    kind: 'wire',
    transports: [
      {
        type: 'socket',
        run: (session) => {
          return new Promise((resolve, reject) => {
            runs.push({ session, end: resolve, fail: reject });
            session.signal.addEventListener('abort', () => {
              resolve(undefined);
            });
          });
        },
      },
    ],
    connection: {
      connect: async ({ credentials }) => {
        return {
          routingKey: String(credentials.account),
          transport: 'socket',
          config: {},
          credentials,
          credentialsExpireAt: null,
        };
      },
      update: async ({ channel, credentials }) => {
        return {
          routingKey: String(channel.credentials.account),
          transport: 'socket',
          config: {},
          credentials: { ...channel.credentials, ...credentials },
          credentialsExpireAt: null,
        };
      },
      teardown: async () => {},
      reaches: null,
      toWire: () => {
        return {};
      },
    },
  };
};

beforeAll(async () => {
  process.env.CHANNEL_WORKER_DISABLED = 'true';
  kinds = connectFixtureKinds();
  removeKind = registerChannelKind(socketKind());
  project = await setupChannelProject({
    prefix: 'chsocket',
    policyActions: [],
  });
});

afterAll(() => {
  delete process.env.CHANNEL_WORKER_DISABLED;
  removeKind();
  kinds.disconnect();
});

beforeEach(async () => {
  runs.length = 0;
  account += 1;
  channelId = await project.post('/api/v1/channels', {
    project_id: project.projectId,
    kind: 'wire',
    credentials: { account },
    default: { action: 'silence' },
  });
});

afterEach(async () => {
  await Promise.all(
    workers.splice(0).map((worker) => {
      return worker.stop({ timeoutMs: 1000 });
    })
  );
  await db.Channel.destroy({ where: { kind: 'wire' } });
});

const newWorker = () => {
  const worker = createSocketWorker();
  workers.push(worker);
  return worker;
};

const channelRow = () => {
  return channelRecords.getByPublicId({ id: channelId });
};

const connection = async () => {
  return db.ChannelConnection.findOne({
    where: { channelId: (await channelRow()).id as number },
    rejectOnEmpty: true,
  });
};

const patch = async (body: Record<string, unknown>) => {
  const res = await project.admin
    .patch(`/api/v1/channels/${channelId}`)
    .send(body);
  expect(res.status).toBe(200);
};

/**
 * Sweeps until the `count`th socket runs. A socket that ended stays held until
 * its release answers, which can come after the release shows in the database.
 */
const reopened = async (args: {
  worker: ReturnType<typeof createSocketWorker>;
  count: number;
}): Promise<Run> => {
  await pollUntil({
    read: async () => {
      await args.worker.sweep();
      return runs.length;
    },
    done: (seen) => {
      return seen === args.count;
    },
  });
  return runs[args.count - 1];
};

const runCount = async (count: number): Promise<Run> => {
  await pollUntil({
    read: () => {
      return runs.length;
    },
    done: (seen) => {
      return seen === count;
    },
  });
  return runs[count - 1];
};

const released = () => {
  return pollUntil({
    read: connection,
    done: ({ leaseToken }) => {
      return leaseToken === null;
    },
  });
};

describe('the lease', () => {
  test('two workers looking at once open one socket', async () => {
    const [first, second] = [newWorker(), newWorker()];
    const held = await Promise.all([first.sweep(), second.sweep()]);

    expect(held.sort()).toEqual([0, 1]);
    await runCount(1);
    await Promise.all([first.sweep(), second.sweep()]);
    expect(runs).toHaveLength(1);
  });

  test('is taken over once its holder stops renewing it', async () => {
    const dead = await takeSocketLease({
      channelDbId: (await channelRow()).id as number,
    });
    expect(dead).not.toBeNull();
    const worker = newWorker();
    expect(await worker.sweep()).toBe(0);

    await db.ChannelConnection.update(
      { leaseExpiresAt: new Date(Date.now() - 1000) },
      { where: { leaseToken: dead!.token } }
    );

    expect(await worker.sweep()).toBe(1);
    await runCount(1);
  });

  test('is handed over at a stop, with the position saved', async () => {
    const [first, second] = [newWorker(), newWorker()];
    await first.sweep();
    const run = await runCount(1);
    await run.session.saveResumeState({ at: 7 });
    await first.stop({ timeoutMs: 1000 });

    expect(run.session.signal.reason).toBe('handover');
    expect(await first.sweep()).toBe(0);
    await second.sweep();
    expect((await runCount(2)).session.resumeState).toEqual({ at: 7 });
  });

  test('a worker that lost it writes nothing more, and lets go', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      await newWorker().sweep();
      const run = await runCount(1);
      await db.ChannelConnection.update(
        { leaseToken: 'another' },
        { where: { channelId: (await channelRow()).id as number } }
      );

      await expect(run.session.saveResumeState({ at: 9 })).rejects.toThrow();
      jest.advanceTimersByTime(10_000);
      await pollUntil({
        read: () => {
          return run.session.signal.aborted;
        },
        done: Boolean,
      });
      expect(run.session.signal.reason).toBe('handover');
      expect(await connection()).toMatchObject({
        leaseToken: 'another',
        resumeState: null,
      });
    } finally {
      jest.useRealTimers();
    }
  });

  test('that cannot be renewed is let go before it lapses', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      await newWorker().sweep();
      const run = await runCount(1);
      await db.sequelize.query(
        `CREATE SEQUENCE renewals_refused;
         CREATE FUNCTION refuse_renewal() RETURNS trigger LANGUAGE plpgsql AS $$
           BEGIN PERFORM nextval('renewals_refused');
             RAISE EXCEPTION 'the database is away'; END $$;
         CREATE TRIGGER refuse_renewal BEFORE UPDATE ON channel_connections
           FOR EACH ROW EXECUTE FUNCTION refuse_renewal()`
      );
      jest.advanceTimersByTime(10_000);
      await pollUntil({
        read: async () => {
          const [refused] = await db.sequelize.query(
            'SELECT 1 FROM renewals_refused WHERE is_called'
          );
          return refused.length > 0;
        },
        done: Boolean,
      });
      jest.advanceTimersByTime(14_000);
      expect(run.session.signal.aborted).toBe(false);
      jest.advanceTimersByTime(1000);

      expect(run.session.signal.reason).toBe('handover');
    } finally {
      jest.useRealTimers();
      await db.sequelize.query(
        'DROP TRIGGER IF EXISTS refuse_renewal ON channel_connections'
      );
    }
  });

  test('is renewed while the socket runs', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      await newWorker().sweep();
      const run = await runCount(1);
      const before = (await connection()).leaseExpiresAt!;
      jest.advanceTimersByTime(10_000);
      await pollUntil({
        read: async () => {
          return (await connection()).leaseExpiresAt!;
        },
        done: (at) => {
          return at > before;
        },
      });
      expect(run.session.signal.aborted).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });
});

test('a channel whose credentials cannot be read holds back no other', async () => {
  await project.post('/api/v1/channels', {
    project_id: project.projectId,
    kind: 'wire',
    credentials: { account: account + 500_000 },
    default: { action: 'silence' },
  });
  await db.Channel.update(
    { encryptedCredentials: 'garbage' },
    { where: { publicId: channelId } }
  );

  expect(await newWorker().sweep()).toBe(1);
});

test('looking at a channel another process holds writes no row', async () => {
  await newWorker().sweep();
  const other = newWorker();
  const sequence = async () => {
    const [rows] = await db.sequelize.query(
      'SELECT last_value FROM channel_connections_id_seq'
    );
    return rows;
  };
  const before = await sequence();
  await other.sweep();
  await other.sweep();

  expect(await sequence()).toEqual(before);
});

describe('a change to the channel', () => {
  test('of its credentials opens another connection, resuming nothing', async () => {
    const worker = newWorker();
    await worker.sweep();
    const run = await runCount(1);
    await run.session.saveResumeState({ at: 3 });
    await patch({ credentials: { secret: 'rotated' } });
    await worker.sweep();
    await released();

    expect(run.session.signal.reason).toBe('over');
    expect((await reopened({ worker, count: 2 })).session).toMatchObject({
      resumeState: null,
      channel: { credentials: { secret: 'rotated' } },
    });
  });

  test('of nothing the connection uses keeps it', async () => {
    const worker = newWorker();
    await worker.sweep();
    const run = await runCount(1);
    await patch({ max_context_messages: 5 });
    await patch({ credentials: {} });
    await worker.sweep();

    expect(run.session.signal.aborted).toBe(false);
  });

  test('that disables it closes the socket, and enabling starts afresh', async () => {
    const worker = newWorker();
    await worker.sweep();
    const run = await runCount(1);
    await run.session.saveResumeState({ at: 3 });
    await patch({ active: false });
    await run.session.onEvent({ dedupeKey: 'late', orderKey: '1', raw: {} });
    expect(await db.ChannelInbound.count()).toBe(0);
    await worker.sweep();
    await released();
    await worker.sweep();
    expect(runs).toHaveLength(1);

    await patch({ active: true });
    expect(
      (await reopened({ worker, count: 2 })).session.resumeState
    ).toBeNull();
  });

  test('that disables it while no process holds it leaves nothing to resume', async () => {
    const worker = newWorker();
    await worker.sweep();
    await (await runCount(1)).session.saveResumeState({ at: 3 });
    await worker.stop({ timeoutMs: 1000 });
    await patch({ active: false });

    expect((await connection()).resumeState).toBeNull();
  });

  test('that deletes it closes the socket', async () => {
    const worker = newWorker();
    await worker.sweep();
    const run = await runCount(1);
    await project.admin.delete(`/api/v1/channels/${channelId}`);
    await worker.sweep();

    expect(run.session.signal.reason).toBe('over');
  });
});

describe('a socket that ends', () => {
  const refusal = { reason: 'bad_key', message: 'No.', providerCode: 4004 };

  const connectionError = async () => {
    const res = await project.admin.get(`/api/v1/channels/${channelId}`);
    return res.body.connection_error;
  };

  test('refused is reported on the channel, and stays closed until it changes', async () => {
    const worker = newWorker();
    await worker.sweep();
    (await runCount(1)).end(refusal);
    await released();

    expect(await connectionError()).toEqual({
      code: 'CHANNEL_CONNECTION_REFUSED',
      message: 'No.',
      meta: {
        reason: 'bad_key',
        provider_code: 4004,
        refused_at: expect.any(String),
      },
    });
    await worker.sweep();
    expect(runs).toHaveLength(1);

    await patch({ credentials: { secret: 'right' } });
    expect(await connectionError()).toBeNull();
    await reopened({ worker, count: 2 });
  });

  test('refused for settings changed meanwhile is tried again', async () => {
    const worker = newWorker();
    await worker.sweep();
    const run = await runCount(1);
    await patch({ credentials: { secret: 'right' } });
    run.end(refusal);
    await released();

    expect(await connectionError()).toBeNull();
    await reopened({ worker, count: 2 });
  });

  test('by a failure is opened again, not at once', async () => {
    const worker = newWorker();
    await worker.sweep();
    const run = await runCount(1);
    await run.session.saveResumeState({ at: 5 });
    run.fail(new Error('lost'));
    await released();
    await worker.sweep();
    expect(runs).toHaveLength(1);

    expect((await reopened({ worker, count: 2 })).session.resumeState).toEqual({
      at: 5,
    });
  });
});

describe('what a socket runs with', () => {
  const open = async () => {
    const channel = await channelRow();
    await db.ChannelConnection.update(
      { leaseExpiresAt: null },
      { where: { channelId: channel.id as number } }
    );
    const lease = await takeSocketLease({ channelDbId: channel.id as number });
    return openSocketSession({
      channel,
      lease: lease!,
      signal: new AbortController().signal,
    });
  };

  test('saves the position once every event before it is stored', async () => {
    const session = await open();
    // Neither is awaited: the save waits for both.
    const events = ['a', 'b'].map((dedupeKey) => {
      return session.onEvent({ dedupeKey, orderKey: '1', raw: {} });
    });
    await session.saveResumeState({ sequence: 2 });

    expect(await db.ChannelInbound.count()).toBe(2);
    await Promise.all(events);
    expect((await open()).resumeState).toEqual({ sequence: 2 });
  });

  test('does not save it past an event that could not be stored', async () => {
    const session = await open();
    const lost = session.onEvent({ dedupeKey: '', orderKey: '1', raw: {} });

    await expect(session.saveResumeState({ sequence: 3 })).rejects.toThrow();
    await expect(lost).rejects.toThrow();
    expect((await open()).resumeState).toBeNull();
  });
});

describe('starting the worker', () => {
  const startedWith = async (env: Record<string, string>) => {
    const before = { ...process.env };
    Object.assign(process.env, env);
    try {
      startChannelSocketWorker();
      const worker = newWorker();
      worker.start();
      await holdsThroughout({
        read: () => {
          return runs.length;
        },
        check: (opened) => {
          expect(opened).toBe(0);
        },
      });
    } finally {
      process.env = before;
    }
  };

  test('opens nothing in a process that handles no channel work', async () => {
    await startedWith({ CHANNEL_WORKER_DISABLED: 'true' });
  });
});
