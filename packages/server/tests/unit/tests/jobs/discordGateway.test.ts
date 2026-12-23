import type { ChildProcess } from 'node:child_process';

import createDebug from 'debug';
import { db } from 'src/db';
import { createSocketWorker } from 'src/lib/channelSocketWorker';

import {
  killWorker,
  startWorker,
} from '../../fixtures/channels/crashWorkerProcess';
import {
  connectDiscord,
  nextId,
  postedTo,
} from '../../fixtures/channels/discordFlow';
import { startChannelFlow } from '../../fixtures/channels/flowSetup';
import { startProviderServer } from '../../fixtures/channels/providerServer';
import { pollUntil } from '../../fixtures/poll';
import { secretSentinel } from '../../fixtures/secretSentinel';

/**
 * A channel's session on Discord's gateway: what is sent to open and to resume
 * it, and that no message is lost while no socket holds it. A test's own worker
 * stands for the process the deploy stops, and the next one for its successor.
 */

const DM_ONLY = 1 << 12;
const EVERYTHING = DM_ONLY | (1 << 0) | (1 << 9) | (1 << 15);

type Worker = ReturnType<typeof createSocketWorker>;

let flow: Awaited<ReturnType<typeof startChannelFlow>>;
const workers: Worker[] = [];

beforeAll(async () => {
  // Only the queues run by themselves: each test holds the sockets.
  process.env.NATURALI_ENGINE_CHANNELS_ENABLED = 'false';
  flow = await startChannelFlow({ prefix: 'discordgateway' });
  process.env.NATURALI_ENGINE_CHANNELS_ENABLED = 'true';
});

afterAll(async () => {
  await flow.stop();
});

beforeEach(() => {
  flow.reset();
  flow.discord.options.acknowledges = true;
  flow.discord.options.greets = true;
  flow.discord.options.heartbeatMs = 45_000;
});

afterEach(async () => {
  for (const worker of workers.splice(0))
    await worker.stop({ timeoutMs: 2000 });
  await db.Channel.update({ active: false }, { where: { active: true } });
});

const newWorker = (): Worker => {
  const worker = createSocketWorker();
  workers.push(worker);
  return worker;
};

type Connected = Awaited<ReturnType<typeof connectDiscord>>;

/** Has the worker hold the channel's session; the greetings Discord had of it. */
const hold = async (args: {
  worker: Worker;
  discord: Connected;
  greetings: number;
}) => {
  await pollUntil({
    read: async () => {
      await args.worker.sweep();
      const { application } = args.discord;
      return {
        greetings: flow.discord.greetingsOf(application).length,
        live: flow.discord.socketOf(application) !== null,
      };
    },
    done: ({ greetings, live }) => {
      return live && greetings >= args.greetings;
    },
  });
  return flow.discord.greetingsOf(args.discord.application).map(({ type }) => {
    return type;
  });
};

const savedState = async (discord: Connected) => {
  const row = await db.ChannelConnection.findOne({
    include: [
      {
        model: db.Channel,
        as: 'channel',
        where: { publicId: discord.channelId },
      },
    ],
  });
  const stored = row?.resumeState as {
    state?: { session_id: string; sequence: number };
  } | null;
  return stored?.state ?? null;
};

const lastSequence = (discord: Connected): number => {
  return flow.discord.sessionOf(discord.application)?.events.length ?? 0;
};

const texts = () => {
  return postedTo(flow).map(({ content }) => {
    return content;
  });
};

const closesOf = (discord: Connected) => {
  return flow.discord.closes
    .filter(({ application }) => {
      return application === discord.application;
    })
    .map(({ code }) => {
      return code;
    });
};

const sendRaw = (discord: Connected, payload: object) => {
  flow.discord.socketOf(discord.application)?.send(JSON.stringify(payload));
};

describe('opening a session', () => {
  test.each([
    ['direct messages', { dms: true, mention_threads: false }, DM_ONLY],
    ['everything', { dms: true, mention_threads: true }, EVERYTHING],
  ])('asks for the intents of %s', async (_, modes, intents) => {
    const discord = await connectDiscord({ flow, modes });
    await hold({ worker: newWorker(), discord, greetings: 1 });

    expect(flow.discord.greetingsOf(discord.application)).toMatchObject([
      { type: 'identify', intents },
    ]);
  });

  test('tries again when Discord names no gateway', async () => {
    const discord = await connectDiscord({ flow });
    let asked = 0;
    flow.discord.overrides.set('GET /gateway', () => {
      asked += 1;
      if (asked > 1) flow.discord.overrides.delete('GET /gateway');
      return { status: 500, body: {} };
    });

    expect(await hold({ worker: newWorker(), discord, greetings: 1 })).toEqual([
      'identify',
    ]);
    expect(asked).toBeGreaterThanOrEqual(1);
  });
});

describe('what the gateway tells of a server', () => {
  test('is not asked of Discord again', async () => {
    const discord = await connectDiscord({ flow });
    await hold({ worker: newWorker(), discord, greetings: 1 });
    const [place, thread, later] = [nextId(), nextId(), nextId()];
    flow.discord.say(discord.application, {
      type: 'GUILD_CREATE',
      data: {
        channels: [{ id: place, type: 0 }],
        threads: [{ id: thread, type: 11, parent_id: place }],
      },
    });
    flow.discord.say(discord.application, {
      type: 'THREAD_CREATE',
      data: { id: later, type: 11, parent_id: place },
    });
    flow.discord.requests.length = 0;
    for (const channel of [thread, later]) {
      discord.inServer({ channel_id: channel, ...discord.naming('oi') });
    }
    await discord.ends(2);

    expect(flow.discord.requestsTo('GET', /^\/channels\//)).toEqual([]);
    const addresses = await db.Address.count({
      where: { identifier: `discord:channel:${place}` },
    });
    expect(addresses).toBe(1);
  });
});

describe('a deploy', () => {
  test('resumes the session, and answers once what was said in between', async () => {
    const discord = await connectDiscord({ flow });
    const stopped = newWorker();
    await hold({ worker: stopped, discord, greetings: 1 });
    discord.direct({ content: 'before' });
    await discord.ends(1);
    await stopped.stop({ timeoutMs: 2000 });

    expect(closesOf(discord)).toEqual([4000]);
    expect(await savedState(discord)).toMatchObject({
      sequence: lastSequence(discord),
    });
    discord.direct({ content: 'meanwhile' });
    const greetings = await hold({
      worker: newWorker(),
      discord,
      greetings: 2,
    });

    expect(greetings).toEqual(['identify', 'resume']);
    await discord.ends(2);
    expect(texts()).toEqual(['You said: before', 'You said: meanwhile']);
    expect(flow.discord.mostSocketsAtOnce()).toBe(1);
  });

  test('never passes a message that is not stored: the next socket is told it again', async () => {
    const discord = await connectDiscord({ flow });
    const worker = newWorker();
    await hold({ worker, discord, greetings: 1 });
    const passed = await savedState(discord);
    await db.sequelize.query(
      `CREATE FUNCTION refuse_event() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN RAISE EXCEPTION 'the database is away'; END $$;
       CREATE TRIGGER refuse_event BEFORE INSERT ON channel_inbound
         FOR EACH ROW EXECUTE FUNCTION refuse_event()`
    );
    discord.direct({ content: 'in flight' });
    discord.direct({ content: 'after it' });
    await pollUntil({
      read: () => {
        return closesOf(discord);
      },
      done: (closes) => {
        return closes.length > 0;
      },
    });
    expect(closesOf(discord)).toEqual([4000]);
    expect(await savedState(discord)).toEqual(passed);
    await db.sequelize.query('DROP TRIGGER refuse_event ON channel_inbound');
    await worker.stop({ timeoutMs: 2000 });

    expect(await hold({ worker: newWorker(), discord, greetings: 2 })).toEqual([
      'identify',
      'resume',
    ]);
    expect(await discord.ends(2)).toEqual([
      ['answered', null],
      ['answered', null],
    ]);
    expect(texts().join()).toContain('in flight');
  });

  test('answers what it took before the stop, though its turn had not ended', async () => {
    const discord = await connectDiscord({ flow });
    const stopped = newWorker();
    await hold({ worker: stopped, discord, greetings: 1 });
    let answer: () => void = () => {};
    const asked = new Promise<void>((resolve) => {
      flow.answerWith(async ({ text }) => {
        resolve();
        await new Promise<void>((settle) => {
          answer = settle;
        });
        const { stubCompletion } =
          await import('../../fixtures/stubChatProvider');
        return stubCompletion({ content: `late ${text}` });
      });
    });
    discord.direct({ content: 'slow' });
    await asked;
    await stopped.stop({ timeoutMs: 2000 });
    await hold({ worker: newWorker(), discord, greetings: 2 });
    answer();

    expect(await discord.ends(1)).toEqual([['answered', null]]);
    expect(texts()).toEqual(['late slow']);
  });
});

describe('an imported channel', () => {
  test('resumes the session the other system left, and misses nothing', async () => {
    const { admin, projectId } = flow.project;
    const discord = await connectDiscord({ flow });
    const other = newWorker();
    await hold({ worker: other, discord, greetings: 1 });
    // The other system closes its socket, and says where it stood.
    await other.stop({ timeoutMs: 2000 });
    const left = await savedState(discord);
    await db.Channel.destroy({ where: { publicId: discord.channelId } });
    discord.direct({ content: 'during the move' });

    const path = '/api/v1/channel-imports/chan_Moved';
    const imported = await admin.put(path).send({
      project_id: projectId,
      kind: 'discord',
      connection: {
        routing_key: discord.application,
        transport: 'socket',
        config: {
          application_id: discord.application,
          modes: { dms: true, mention_threads: true },
        },
        credentials: { bot_token: `${discord.application}.secret` },
        resume_state: left,
      },
      default: { action: 'agent', agent_id: discord.agentId },
    });
    expect(imported.status).toBe(200);
    expect(JSON.stringify(imported.body)).not.toContain(left!.session_id);
    await admin.patch('/api/v1/channels/chan_Moved').send({ active: true });

    expect(await hold({ worker: newWorker(), discord, greetings: 2 })).toEqual([
      'identify',
      'resume',
    ]);
    await pollUntil({
      read: texts,
      done: (posted) => {
        return posted.length === 1;
      },
    });
    expect(texts()).toEqual(['You said: during the move']);
  });
});

describe('a worker killed with no cleanup', () => {
  let dead: ChildProcess | undefined;

  afterEach(async () => {
    if (dead) await killWorker(dead);
  });

  test('is replaced by another, which misses nothing', async () => {
    const provider = await startProviderServer({
      hangs: () => {
        return false;
      },
    });
    const discord = await connectDiscord({ flow });
    try {
      dead = await startWorker({ providerUrl: provider.url });
      await pollUntil({
        read: () => {
          return savedState(discord);
        },
        done: (state) => {
          return state !== null;
        },
      });
      const successor = newWorker();
      expect(await successor.sweep()).toBe(0);
      await killWorker(dead);
      discord.direct({ content: 'anyone?' });
      expect(await successor.sweep()).toBe(0);
      // Its lease, which nothing renews, once it lapses.
      await db.ChannelConnection.update(
        { leaseExpiresAt: new Date(Date.now() - 1000) },
        { where: {} }
      );

      expect(await hold({ worker: successor, discord, greetings: 2 })).toEqual([
        'identify',
        'resume',
      ]);
      expect(await discord.ends(1)).toEqual([['answered', null]]);
      expect(texts()).toEqual(['You said: anyone?']);
      expect(flow.discord.mostSocketsAtOnce()).toBe(1);
    } finally {
      await provider.close();
    }
  });
});

describe('a session interrupted', () => {
  const reconnected = async (args: {
    interrupt: (discord: Connected) => void | Promise<void>;
  }) => {
    const discord = await connectDiscord({ flow });
    const worker = newWorker();
    await hold({ worker, discord, greetings: 1 });
    await args.interrupt(discord);
    await pollUntil({
      read: () => {
        return closesOf(discord).length;
      },
      done: (closes) => {
        return closes > 0;
      },
    });
    discord.direct({ content: 'still there?' });
    const greetings = await hold({ worker, discord, greetings: 2 });
    return { discord, greetings };
  };

  test.each([
    [
      'Discord asks to reconnect',
      (discord: Connected) => {
        return sendRaw(discord, { op: 7 });
      },
    ],
    [
      'the session is said to be resumable',
      (discord: Connected) => {
        return sendRaw(discord, { op: 9, d: true });
      },
    ],
    [
      'the connection drops',
      (discord: Connected) => {
        flow.discord.socketOf(discord.application)?.terminate();
      },
    ],
  ])('is resumed when %s', async (_, interrupt) => {
    const { discord, greetings } = await reconnected({ interrupt });

    expect(greetings).toEqual(['identify', 'resume']);
    expect(await discord.ends(1)).toEqual([['answered', null]]);
  });

  test.each([
    [
      'Discord forgot it',
      (discord: Connected) => {
        return sendRaw(discord, { op: 9, d: false });
      },
    ],
    [
      'it timed out',
      (discord: Connected) => {
        flow.discord.socketOf(discord.application)?.close(4009);
      },
    ],
  ])('begins afresh when %s', async (_, interrupt) => {
    const { greetings } = await reconnected({ interrupt });

    expect(greetings).toEqual(['identify', 'identify']);
  });

  test('is resumed when Discord stops answering heartbeats', async () => {
    flow.discord.options.heartbeatMs = 100;
    flow.discord.options.acknowledges = false;
    const discord = await connectDiscord({ flow });
    const worker = newWorker();
    await hold({ worker, discord, greetings: 1 });
    await pollUntil({
      read: () => {
        return closesOf(discord).length;
      },
      done: (closes) => {
        return closes > 0;
      },
    });
    flow.discord.options.acknowledges = true;

    expect(await hold({ worker, discord, greetings: 2 })).toEqual([
      'identify',
      'resume',
    ]);
  });

  test('is given up when Discord says nothing, and dialled again', async () => {
    flow.discord.options.greets = false;
    const discord = await connectDiscord({ flow });
    const { opened } = flow.discord;
    const before = opened.count;
    const worker = newWorker();
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      await worker.sweep();
      await pollUntil({
        read: () => {
          return opened.count;
        },
        done: (count) => {
          return count > before;
        },
      });
      flow.discord.options.greets = true;
      await pollUntil({
        read: () => {
          jest.advanceTimersByTime(500);
          return flow.discord.greetingsOf(discord.application).length;
        },
        done: (greetings) => {
          return greetings === 1;
        },
      });
    } finally {
      jest.useRealTimers();
    }
  });

  test('beats when asked, with the last event it has handled', async () => {
    const discord = await connectDiscord({ flow });
    await hold({ worker: newWorker(), discord, greetings: 1 });
    discord.direct();
    await discord.ends(1);
    flow.discord.heartbeats.length = 0;
    sendRaw(discord, { op: 1 });

    const [beat] = await pollUntil({
      read: () => {
        return flow.discord.heartbeats;
      },
      done: (beats) => {
        return beats.length > 0;
      },
    });
    expect(beat).toBe(lastSequence(discord));
  });

  test('saves the position of what it leaves unstored at each beat', async () => {
    flow.discord.options.heartbeatMs = 100;
    const discord = await connectDiscord({ flow });
    await hold({ worker: newWorker(), discord, greetings: 1 });
    // Nobody speaks to the bot, so nothing is stored.
    discord.inServer({ content: 'bom dia', channel_id: nextId() });

    await pollUntil({
      read: () => {
        return savedState(discord);
      },
      done: (state) => {
        return state?.sequence === 2;
      },
    });
    expect(
      await db.ChannelInbound.count({ where: { status: 'pending' } })
    ).toBe(0);
  });
});

describe('a connection Discord refuses', () => {
  const connectionError = async (discord: Connected) => {
    const res = await flow.project.admin.get(
      `/api/v1/channels/${discord.channelId}`
    );
    return res.body.connection_error;
  };

  test.each([
    [4004, 'invalid_bot_token'],
    [4014, 'disallowed_intents'],
    [4013, 'gateway_rejected'],
  ])(
    'with %d is reported as %s until the channel changes',
    async (code, reason) => {
      const discord = await connectDiscord({ flow });
      flow.discord.refusals.set(discord.application, code);
      const worker = newWorker();
      await worker.sweep();

      const error = await pollUntil({
        read: () => {
          return connectionError(discord);
        },
        done: Boolean,
      });
      expect(error).toMatchObject({
        code: 'CHANNEL_CONNECTION_REFUSED',
        meta: { reason, provider_code: code },
      });
      await worker.sweep();
      expect(flow.discord.greetingsOf(discord.application)).toHaveLength(1);

      flow.discord.refusals.delete(discord.application);
      const fixed = await flow.project.admin
        .patch(`/api/v1/channels/${discord.channelId}`)
        .send({ credentials: { bot_token: `${discord.application}.new` } });
      expect(fixed.body.connection_error).toBeNull();
      await hold({ worker, discord, greetings: 2 });
    }
  );
});

describe('a change to the channel', () => {
  test('of its token ends the session and identifies with the new one', async () => {
    const discord = await connectDiscord({ flow });
    const worker = newWorker();
    await hold({ worker, discord, greetings: 1 });
    await flow.project.admin
      .patch(`/api/v1/channels/${discord.channelId}`)
      .send({ credentials: { bot_token: `${discord.application}.new` } });
    await hold({ worker, discord, greetings: 2 });

    expect(closesOf(discord)).toEqual([1000]);
    expect(flow.discord.greetingsOf(discord.application)[1]).toMatchObject({
      type: 'identify',
      token: `${discord.application}.new`,
    });
    expect(flow.discord.mostSocketsAtOnce()).toBe(1);
  });
});

describe('the bot token', () => {
  const SECRET = secretSentinel({ label: 'bottoken' });

  test('is neither logged nor stored as it is, whatever happens to it', async () => {
    const logged: string[] = [];
    const [enabled, write] = [createDebug.names, createDebug.log];
    createDebug.log = (...line: unknown[]) => {
      logged.push(JSON.stringify(line));
    };
    createDebug.enable('naturali-engine:*');
    try {
      const discord = await connectDiscord({ flow });
      const token = `${discord.application}.${SECRET}`;
      await flow.project.admin
        .patch(`/api/v1/channels/${discord.channelId}`)
        .send({ credentials: { bot_token: token } });
      const worker = newWorker();
      await hold({ worker, discord, greetings: 1 });
      flow.kinds.refuse('POST /channels/{id}/messages');
      discord.direct({ content: 'hi' });
      await discord.ends(1);
      flow.kinds.allow('POST /channels/{id}/messages');
      flow.discord.socketOf(discord.application)?.close(4004);
      await pollUntil({
        read: async () => {
          return (
            await flow.project.admin.get(
              `/api/v1/channels/${discord.channelId}`
            )
          ).body;
        },
        done: (body) => {
          expect(JSON.stringify(body)).not.toContain(SECRET);
          return body.connection_error !== null;
        },
      });
    } finally {
      createDebug.log = write;
      createDebug.disable();
      createDebug.enable(enabled.join(','));
    }

    expect(logged.join('\n')).toContain('channel-socket');
    expect(logged.join('\n')).not.toContain(SECRET);
    const [tables] = await db.sequelize.query(
      `SELECT table_name AS name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`
    );
    for (const { name } of tables as Array<{ name: string }>) {
      const [rows] = await db.sequelize.query(
        `SELECT 1 FROM "${name}" AS row WHERE row::text LIKE '%${SECRET}%'`
      );
      expect({ name, holding: rows.length }).toEqual({ name, holding: 0 });
    }
  });
});
