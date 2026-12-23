import { type ChildProcess, spawn } from 'node:child_process';
import path from 'node:path';

import { db } from 'src/db';
import { builtInChannelKinds } from 'src/lib/channelRegistry';
import { startQueueWorker, stopQueueWorker } from 'src/lib/queues';

import {
  outcomesOf,
  postsOf,
  sendHook,
  settledOutcomes,
} from '../../fixtures/channels/channelFlow';
import { setupChannelProject } from '../../fixtures/channels/connectedKinds';
import { registerFixtureKinds } from '../../fixtures/channels/fixtureKinds';
import { KIND_DRIVERS } from '../../fixtures/channels/kindDrivers';
import {
  httpProvider,
  startProviderServer,
} from '../../fixtures/channels/providerServer';
import { pollUntil } from '../../fixtures/poll';
import {
  startStubChatProvider,
  type StubChatProvider,
  stubCompletion,
} from '../../fixtures/stubChatProvider';
import { readTestDatabaseConnection } from '../../testDatabase';

/**
 * A worker is killed with `SIGKILL`, no cleanup, while it holds one
 * conversation at each step; another takes over and every contact is answered.
 * A step is held where the worker writes to the database by a trigger, and
 * where it waits on the model or the provider by one that never answers, so no
 * production code knows of it.
 */

const SERVER_DIR = path.join(__dirname, '../../../..');

/** Who is held at each step, by the text they write. */
const PEOPLE = {
  /** Acknowledged, and not routed yet. */
  unrouted: 1,
  /** The message is in the session; no turn is recorded. */
  stored: 2,
  /** The model is answering. */
  running: 3,
  /** The turn settled; its reply is not stored. */
  settled: 4,
  /** The provider took the answer; that is not recorded. */
  posting: 5,
  /** The model is answering the last attempt. */
  exhausted: 6,
} as const;

type Step = keyof typeof PEOPLE;
const STEPS = Object.keys(PEOPLE) as Step[];

let project: Awaited<ReturnType<typeof setupChannelProject>>;
let model: StubChatProvider;
let provider: Awaited<ReturnType<typeof startProviderServer>>;
let disconnect: () => void;
/** Whether the model and the provider leave their step's request unanswered. */
let holding = true;
let heldByModel = 0;
let heldByProvider = 0;

const query = async (sql: string): Promise<Record<string, unknown>[]> => {
  const [rows] = await db.sequelize.query(sql);
  return rows as Record<string, unknown>[];
};

/** Holds a write in the database for as long as the gate is closed. */
const holdInsert = async (args: { table: string; when: string }) => {
  await query(
    `CREATE TRIGGER crash_hold BEFORE INSERT ON "${args.table}"
       FOR EACH ROW WHEN (${args.when}) EXECUTE FUNCTION crash_hold()`
  );
};

const backends = async (): Promise<number[]> => {
  const rows = await query(
    'SELECT pid FROM pg_stat_activity WHERE datname = current_database()'
  );
  return rows.map(({ pid }) => {
    return Number(pid);
  });
};

const startWorker = async (): Promise<ChildProcess> => {
  const connection = readTestDatabaseConnection();
  const [{ name }] = await query('SELECT current_database() AS name');
  const worker = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      path.join(SERVER_DIR, 'tests/unit/fixtures/channels/crashWorker.ts'),
    ],
    {
      cwd: SERVER_DIR,
      env: {
        ...process.env,
        TSX_TSCONFIG_PATH: path.join(SERVER_DIR, 'tests/tsconfig.json'),
        CHANNEL_WORKER_DISABLED: 'false',
        CRASH_PROVIDER_URL: provider.url,
        DATABASE_HOST: connection.host,
        DATABASE_PORT: String(connection.port),
        DATABASE_NAME: String(name),
        DATABASE_USER: connection.username,
        DATABASE_PASSWORD: connection.password,
      },
      stdio: ['ignore', 'pipe', 'inherit'],
    }
  );
  await new Promise<void>((resolve, reject) => {
    worker.stdout?.once('data', () => {
      resolve();
    });
    worker.once('exit', (code) => {
      reject(new Error(`the worker exited with ${code}`));
    });
  });
  return worker;
};

/** Kills the worker, and the connections it held. */
const kill = async (args: { worker: ChildProcess; own: number[] }) => {
  const { own, worker } = args;
  if (worker.exitCode !== null || worker.signalCode !== null) return;
  const gone = new Promise<void>((resolve) => {
    worker.removeAllListeners('exit').once('exit', () => {
      resolve();
    });
  });
  worker.kill('SIGKILL');
  await gone;
  await query(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
      WHERE datname = current_database() AND pid NOT IN (${own.join(',')})
        AND pid <> pg_backend_pid() AND backend_start > (
          SELECT started_at FROM crash_gate)`
  );
};

beforeAll(async () => {
  process.env.CHANNEL_WORKER_DISABLED = 'true';
  // Polled faster, three queues hold the pool's few connections on a loaded
  // machine, and the turns wait for one longer than a poll's budget.
  process.env.CHANNEL_WORKER_INTERVAL_MS = '500';
  model = await startStubChatProvider({
    reply: async (request) => {
      const text = JSON.stringify(request.messages?.at(-1)?.content);
      if (holding && /running|exhausted/.test(text)) {
        heldByModel += 1;
        await new Promise(() => {});
      }
      const step = STEPS.find((candidate) => {
        return text.includes(candidate);
      });
      return stubCompletion({ content: `answer to ${step}` });
    },
  });
  provider = await startProviderServer({
    hangs: ({ payload }) => {
      const hangs =
        holding && JSON.stringify(payload).includes('answer to posting');
      if (hangs) heldByProvider += 1;
      return hangs;
    },
  });
  disconnect = registerFixtureKinds(httpProvider(provider.url));
  project = await setupChannelProject({ prefix: 'chcrash', policyActions: [] });
  await query(
    `CREATE TABLE crash_gate (closed boolean, started_at timestamptz)`
  );
  await query(`INSERT INTO crash_gate VALUES (false, now())`);
  await query(`CREATE FUNCTION crash_hold() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      WHILE (SELECT closed FROM crash_gate) LOOP PERFORM pg_sleep(0.05); END LOOP;
      RETURN NEW;
    END $$`);
});

afterAll(async () => {
  await stopQueueWorker({ timeoutMs: 1000 });
  delete process.env.CHANNEL_WORKER_DISABLED;
  disconnect();
  await provider.close();
  void model.close();
});

test('every kind the server has, set up here or not, has a driver to crash with', () => {
  const driven = KIND_DRIVERS.map(({ kind }) => {
    return kind;
  });
  expect(driven).toEqual(expect.arrayContaining(builtInChannelKinds()));
});

describe.each(KIND_DRIVERS)(
  'a worker killed holding $kind messages',
  (driver) => {
    const account = 9100 + KIND_DRIVERS.indexOf(driver);
    let channelId: string;
    let worker: ChildProcess | undefined;
    let own: number[] = [];
    const agents = new Map<Step, string>();

    const write = async (step: Step) => {
      const person = PEOPLE[step];
      return sendHook(
        await driver.message({
          account,
          channelId,
          person,
          text: step,
          id: person,
        })
      );
    };

    const createModelAgent = async () => {
      const providerId = await project.post('/api/v1/ai-providers', {
        project_id: project.projectId,
        name: `crash-${driver.kind}-${agents.size}`,
        provider: 'ollama',
        default_model: 'stub-model',
        base_url: model.baseUrl,
      });
      return project.createAgent({ ai_provider_id: providerId });
    };

    beforeAll(async () => {
      holding = true;
      heldByModel = 0;
      heldByProvider = 0;
      provider.requests.length = 0;
      for (const step of STEPS) agents.set(step, await createModelAgent());
      channelId = await project.post('/api/v1/channels', {
        project_id: project.projectId,
        kind: driver.kind,
        config: driver.config?.(account),
        credentials: driver.credentials(account),
        default: { action: 'agent', agent_id: agents.get('unrouted') },
      });
      for (const step of STEPS) {
        if (step === 'unrouted') continue;
        await project.post('/api/v1/addresses', {
          project_id: project.projectId,
          identifier: driver.identifier({ account, person: PEOPLE[step] }),
          action: 'agent',
          agent_id: agents.get(step),
        });
      }
      const settledAgent = await db.Agent.findOne({
        where: { publicId: agents.get('settled') },
        rejectOnEmpty: true,
      });
      const unrouted = driver.identifier({ account, person: PEOPLE.unrouted });
      await holdInsert({
        table: 'addresses',
        when: `NEW.identifier = '${unrouted}'`,
      });
      await holdInsert({
        table: 'generations',
        when: `NEW.agent_public_id = '${agents.get('stored')}'`,
      });
      await holdInsert({
        table: 'conversation_messages',
        when: `NEW.role = 'assistant' AND NEW.agent_id = ${settledAgent.id}`,
      });

      for (const step of STEPS) {
        expect((await write(step)).status).toBe(200);
      }
      own = await backends();
      await query('UPDATE crash_gate SET closed = true, started_at = now()');
      worker = await startWorker();
      await pollUntil({
        read: async () => {
          const [{ held }] = await query(
            `SELECT count(*)::int AS held FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event = 'PgSleep'`
          );
          return { database: held, heldByModel, heldByProvider };
        },
        done: (seen) => {
          return (
            seen.database === 3 &&
            seen.heldByModel === 2 &&
            seen.heldByProvider === 1
          );
        },
      });
      await kill({ worker, own });

      for (const table of [
        'addresses',
        'generations',
        'conversation_messages',
      ]) {
        await query(`DROP TRIGGER crash_hold ON "${table}"`);
      }
      holding = false;
      // The leases the dead worker renews no more, once they lapse.
      await query(
        `UPDATE queue_items SET lease_expires_at = now() - interval '1 second'
        WHERE claimed_at IS NOT NULL`
      );
      await query(
        `UPDATE generations SET lease_expires_at = now() - interval '1 second'
        WHERE status = 'running'`
      );
      await query(
        `UPDATE sessions SET generating_at = now() - interval '61 seconds'
        WHERE generating_at IS NOT NULL`
      );
      // Its two earlier attempts were interrupted as this one was.
      await query(
        `UPDATE queue_items SET failures = 2 WHERE queue = 'channel_turns'
        AND (payload->>'inbound_id')::int = (
          SELECT id FROM channel_inbound WHERE turn->>'text' = 'exhausted'
            AND channel_id = (SELECT id FROM channels WHERE public_id = '${channelId}'))`
      );
      await stopQueueWorker({ timeoutMs: 0 });
      process.env.CHANNEL_WORKER_DISABLED = 'false';
      startQueueWorker();
      try {
        await settledOutcomes({ channelId, events: STEPS.length });
      } finally {
        process.env.CHANNEL_WORKER_DISABLED = 'true';
        await stopQueueWorker({ timeoutMs: 1000 });
      }
    });

    afterAll(async () => {
      if (worker) await kill({ worker, own });
    });

    const postsTo = (step: Step): string[] => {
      return postsOf({ driver, requests: provider.requests })
        .filter(({ person }) => {
          return person === String(PEOPLE[step]);
        })
        .map(({ text }) => {
          return text;
        });
    };

    test.each<Step>(['unrouted', 'stored', 'running', 'settled'])(
      'one answer is delivered to a message it left %s',
      (step) => {
        expect(postsTo(step)).toEqual([`answer to ${step}`]);
      }
    );

    test('an answer posted but not recorded is sent again, never lost', () => {
      expect(postsTo('posting')).toEqual([
        'answer to posting',
        'answer to posting',
      ]);
      const [first, resent] = provider.requests.filter(({ payload }) => {
        return JSON.stringify(payload).includes('answer to posting');
      });
      expect(resent).toEqual(first);
    });

    test('the error line is delivered once the attempts are spent', () => {
      expect(postsTo('exhausted')).toEqual([
        'This assistant can’t reply right now. Please try again later.',
      ]);
    });

    test('every event ends in one outcome, and none is left pending', async () => {
      const outcomes = await outcomesOf(channelId);
      expect(
        outcomes.map(({ status }) => {
          return status;
        })
      ).toEqual([
        'answered',
        'answered',
        'answered',
        'answered',
        'answered',
        'failed',
      ]);
      expect(
        await db.ChannelDelivery.count({ where: { status: 'pending' } })
      ).toBe(0);
    });

    test('the session holds each message and its reply once', async () => {
      for (const step of ['stored', 'running', 'settled'] as const) {
        const sessions = await project.admin.get(
          `/api/v1/sessions?agent_id=${agents.get(step)}`
        );
        expect(sessions.body.data).toHaveLength(1);
        const messages = await project.admin.get(
          `/api/v1/sessions/${sessions.body.data[0].id}/messages`
        );
        expect(
          messages.body.data
            .map(({ role }: { role: string }) => {
              return role;
            })
            .sort()
        ).toEqual(['assistant', 'user']);
      }
    });
  }
);
