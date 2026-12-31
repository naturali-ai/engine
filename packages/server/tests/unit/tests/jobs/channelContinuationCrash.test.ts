import type { ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { db } from 'src/db';
import {
  startChannelSocketWorker,
  stopChannelSocketWorker,
} from 'src/lib/channelSocketWorker';
import { turnOf } from 'src/lib/channelTurnRecord';
import { startQueueWorker, stopQueueWorker } from 'src/lib/queues';

import { approvalAnswer, tellsOutcome } from '../../fixtures/approvalDecisions';
import {
  outcomesOf,
  postsOf,
  settledOutcomes,
  tell,
} from '../../fixtures/channels/channelFlow';
import { setupChannelProject } from '../../fixtures/channels/connectedKinds';
import {
  closeGate,
  createCrashGate,
  heldWrites,
  holdInsert,
  kill,
  lapseLeases,
  removeHolds,
} from '../../fixtures/channels/crashHarness';
import { startWorker } from '../../fixtures/channels/crashWorkerProcess';
import {
  type DiscordServer,
  startDiscordServer,
} from '../../fixtures/channels/discordServer';
import { registerFixtureKinds } from '../../fixtures/channels/fixtureKinds';
import { KIND_DRIVERS } from '../../fixtures/channels/kindDrivers';
import {
  httpProvider,
  startProviderServer,
} from '../../fixtures/channels/providerServer';
import { pollUntil } from '../../fixtures/poll';
import { secretSentinel } from '../../fixtures/secretSentinel';
import {
  startStubChatProvider,
  type StubChatProvider,
  stubCompletion,
} from '../../fixtures/stubChatProvider';

/**
 * What an approval leads to on a channel, answered with a person's credential,
 * across a worker killed at each step (`channelCrash.test.ts`, whose gate it
 * uses): the contact reads one answer, or the error line.
 */

/** Who is held at each step, by the text they write. */
const PEOPLE = {
  /** The decision settled; the conversation's queue does not hold its turn. */
  handing: 1,
  /** The queue holds the turn; no generation is recorded. */
  queued: 2,
  /** The model is answering: the credential is gone. */
  running: 3,
  /** The turn settled; its reply is not stored. */
  settled: 4,
} as const;

type Step = keyof typeof PEOPLE;
const STEPS = Object.keys(PEOPLE) as Step[];
const CREDENTIAL = secretSentinel({ label: 'approver' });

const stepIn = (value: unknown): Step | undefined => {
  const text = JSON.stringify(value);
  return STEPS.find((step) => {
    return text.includes(`step ${step}`);
  });
};

let project: Awaited<ReturnType<typeof setupChannelProject>>;
let model: StubChatProvider;
let provider: Awaited<ReturnType<typeof startProviderServer>>;
let discord: DiscordServer;
let tools: Server;
let toolsUrl: string;
let disconnect: () => void;
let holding = false;
let heldByModel = 0;
/** The credential each call of the continued turns' tool arrived with. */
const lookups: Array<string | undefined> = [];

const setWorker = (on: boolean) => {
  const disabled = on ? 'false' : 'true';
  process.env.CHANNEL_WORKER_DISABLED = disabled;
  process.env.SESSION_TURN_WORKER_DISABLED = disabled;
};

const withWorker = async (run: () => Promise<unknown>): Promise<void> => {
  setWorker(true);
  startQueueWorker();
  startChannelSocketWorker();
  try {
    await run();
  } finally {
    setWorker(false);
    await stopChannelSocketWorker({ timeoutMs: 1000 });
    await stopQueueWorker({ timeoutMs: 1000 });
  }
};

const callTool = (name: string, input: object = {}) => {
  return stubCompletion({
    toolCalls: [{ id: `call_${name}`, name, arguments: JSON.stringify(input) }],
  });
};

beforeAll(async () => {
  setWorker(false);
  process.env.CHANNEL_WORKER_INTERVAL_MS = '500';
  process.env.SESSION_TURN_WORKER_INTERVAL_MS = '500';
  tools = createServer((req, res) => {
    const header = Object.entries(req.headers).find(([name]) => {
      return name.endsWith('-context-approver');
    });
    lookups.push(header && String(header[1]));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ok":true}');
  });
  await new Promise<void>((resolve) => {
    tools.listen(0, '127.0.0.1', resolve);
  });
  toolsUrl = `http://127.0.0.1:${(tools.address() as AddressInfo).port}`;
  model = await startStubChatProvider({
    reply: async (request) => {
      const last = request.messages?.at(-1);
      const step = stepIn(request.messages);
      const told = tellsOutcome(request);
      if (last?.role === 'tool' && !told) {
        const looked = JSON.stringify(last).includes('call_lookup');
        return stubCompletion({
          content: looked ? `told of step ${step}` : 'waiting',
        });
      }
      if (!told) {
        return callTool('refund', { approval_reasoning: 'asked' });
      }
      if (holding && step === 'running') {
        heldByModel += 1;
        await new Promise(() => {});
      }
      return callTool('lookup');
    },
  });
  provider = await startProviderServer({
    hangs: () => {
      return false;
    },
  });
  disconnect = registerFixtureKinds(httpProvider(provider.url));
  // The worker inherits its address.
  discord = await startDiscordServer({ call: httpProvider(provider.url) });
  project = await setupChannelProject({ prefix: 'chcont', policyActions: [] });
  await createCrashGate();
});

afterAll(async () => {
  await stopQueueWorker({ timeoutMs: 1000 });
  delete process.env.CHANNEL_WORKER_DISABLED;
  delete process.env.SESSION_TURN_WORKER_DISABLED;
  delete process.env.SESSION_TURN_WORKER_INTERVAL_MS;
  disconnect();
  await discord.close();
  await provider.close();
  void model.close();
  tools.close();
});

describe.each(KIND_DRIVERS)(
  'a worker killed holding what $kind approvals lead to',
  (driver) => {
    const account = 9300 + KIND_DRIVERS.indexOf(driver);
    let channelId: string;
    let worker: ChildProcess | undefined;
    /** What the database holds as the worker dies. */
    let left: { rows: unknown; sealed: string[] };

    const createGatedAgent = async (step: Step) => {
      const { post, projectId } = project;
      const name = `${driver.kind}-${step}`;
      const providerId = await post('/api/v1/ai-providers', {
        project_id: projectId,
        name,
        provider: 'ollama',
        default_model: 'stub-model',
        base_url: model.baseUrl,
      });
      const guardrailId = await post('/api/v1/guardrails', {
        project_id: projectId,
        name,
        document: { class: 'require_decision' },
      });
      const createTool = (tool: string, body: object) => {
        return post('/api/v1/tools', {
          project_id: projectId,
          name: tool,
          type: 'http',
          description: tool,
          parameters: { type: 'object', properties: {} },
          execute: { url: toolsUrl, method: 'POST' },
          ...body,
        });
      };
      return project.createAgent({
        ai_provider_id: providerId,
        run_as: 'agent',
        policy_ids: [
          await post('/api/v1/policies', {
            name,
            document: {
              statement: [{ effect: 'Allow', action: ['tools:CallTool'] }],
            },
          }),
        ],
        tool_bindings: [
          {
            tool_id: await createTool('refund', {
              guardrail_ids: [guardrailId],
            }),
          },
          { tool_id: await createTool('lookup', {}) },
        ],
        max_steps: 3,
      });
    };

    const channelRow = () => {
      return db.Channel.findOne({
        where: { publicId: channelId },
        rejectOnEmpty: true,
      });
    };

    const continuations = async () => {
      const channel = await channelRow();
      return db.ChannelInbound.findAll({
        where: { channelId: channel.id as number, source: 'continuation' },
        order: [['id', 'ASC']],
      });
    };

    beforeAll(async () => {
      holding = true;
      heldByModel = 0;
      lookups.length = 0;
      provider.requests.length = 0;
      const agents = new Map<Step, string>();
      for (const step of STEPS) agents.set(step, await createGatedAgent(step));
      channelId = await project.post('/api/v1/channels', {
        project_id: project.projectId,
        kind: driver.kind,
        config: driver.config?.(account),
        credentials: driver.credentials(account),
        default: { action: 'agent', agent_id: agents.get('handing') },
      });
      await withWorker(async () => {
        for (const step of STEPS) {
          const person = PEOPLE[step];
          await project.post('/api/v1/addresses', {
            project_id: project.projectId,
            identifier: driver.identifier({ account, person }),
            action: 'agent',
            agent_id: agents.get(step),
          });
          await tell({
            driver,
            servers: { discord },
            message: {
              account,
              channelId,
              person,
              text: `step ${step}`,
              id: person,
            },
          });
        }
        await settledOutcomes({ channelId, events: STEPS.length });
      });
      const pending = await project.admin
        .get('/api/v1/decisions')
        .query({ project_id: project.projectId, status: 'pending' });
      expect(pending.body.data).toHaveLength(STEPS.length);
      for (const { id } of pending.body.data) {
        const answered = await project.admin
          .post(`/api/v1/decisions/${id}/answer`)
          .send(
            approvalAnswer({
              approved: false,
              reason: 'no',
              tool_context: { approver: CREDENTIAL },
            })
          );
        expect(answered.status).toBe(200);
      }

      const conversation = await db.ChannelConversation.findOne({
        where: {
          channelId: (await channelRow()).id as number,
          agentPublicId: agents.get('handing'),
        },
        rejectOnEmpty: true,
      });
      const settling = await db.Agent.findOne({
        where: { publicId: agents.get('settled') },
        rejectOnEmpty: true,
      });
      await holdInsert({
        table: 'channel_inbound',
        when: `NEW.channel_conversation_id = ${conversation.id}`,
      });
      await holdInsert({
        table: 'generations',
        when: `NEW.agent_public_id = '${agents.get('queued')}'`,
      });
      await holdInsert({
        table: 'conversation_messages',
        when: `NEW.role = 'assistant' AND NEW.agent_id = ${settling.id}`,
      });
      await closeGate();
      worker = await startWorker({ providerUrl: provider.url });
      await pollUntil({
        read: async () => {
          return { database: await heldWrites(), heldByModel };
        },
        done: (seen) => {
          return seen.database === 3 && seen.heldByModel === 1;
        },
      });
      await kill(worker);
      const rows = await continuations();
      left = {
        rows: [rows, await db.QueueItem.findAll()],
        sealed: rows.map((row) => {
          const turn = turnOf(row);
          return turn?.type === 'continuation'
            ? typeof turn.sealed?.tool_context
            : 'none';
        }),
      };

      await removeHolds([
        'channel_inbound',
        'generations',
        'conversation_messages',
      ]);
      holding = false;
      await lapseLeases();
      await withWorker(() => {
        return settledOutcomes({ channelId, events: STEPS.length * 2 });
      });
    });

    afterAll(async () => {
      if (worker) await kill(worker);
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

    test.each<Step>(['handing', 'queued', 'settled'])(
      'one answer is delivered to a contact it left %s',
      (step) => {
        expect(postsTo(step)).toEqual(['waiting', `told of step ${step}`]);
      }
    );

    test('a turn that began with the credential is not run again without it', () => {
      expect(postsTo('running')).toEqual([
        'waiting',
        'This assistant can’t reply right now. Please try again later.',
      ]);
    });

    test('the turn’s tools receive the credential, each once', () => {
      expect(lookups).toEqual([CREDENTIAL, CREDENTIAL, CREDENTIAL]);
    });

    test('the credential waits encrypted, and only until its turn starts', () => {
      expect(JSON.stringify(left.rows)).not.toContain(CREDENTIAL);
      // `queued` alone still waits; `running` and `settled` began.
      expect(left.sealed.sort()).toEqual(['string', 'undefined', 'undefined']);
    });

    test('every continuation ends in one outcome', async () => {
      const outcomes = (await outcomesOf(channelId)).filter(({ source }) => {
        return source === 'continuation';
      });
      expect(
        outcomes
          .map(({ status }) => {
            return status;
          })
          .sort()
      ).toEqual(['answered', 'answered', 'answered', 'failed']);
      expect(
        await db.ChannelDelivery.count({ where: { status: 'pending' } })
      ).toBe(0);
    });
  }
);
