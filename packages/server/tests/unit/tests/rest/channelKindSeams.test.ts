import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { db } from 'src/db';
import type {
  ChannelDefinition,
  ChannelSurface,
  MessageHandling,
} from 'src/lib/channelDefinition';
import { deliveryQueue } from 'src/lib/channelQueueNames';
import { registerChannelKind } from 'src/lib/channelRegistry';
import { enqueue } from 'src/lib/queue';

import { settledOutcomes } from '../../fixtures/channels/channelFlow';
import { TELEGRAM_WEBHOOK_KEY } from '../../fixtures/channels/fixtureKinds';
import { startChannelFlow } from '../../fixtures/channels/flowSetup';
import {
  type HookRequest,
  WEBHOOK_DRIVERS,
  type WebhookDriver,
  webhookDriver,
} from '../../fixtures/channels/kindDrivers';
import { telegramChannel } from '../../fixtures/channels/telegramChannel';
import { pollUntil } from '../../fixtures/poll';
import { stubCompletion } from '../../fixtures/stubChatProvider';
import { testClient } from '../../testClient';

// What a kind may state beyond the ones the fixtures use: a kind of this file's
// own, whose seams each test sets.

const telegram = WEBHOOK_DRIVERS.find(({ kind }) => {
  return kind === 'telegram';
}) as WebhookDriver;

type Seams = {
  handling: MessageHandling;
  parse?: ChannelDefinition['parse'];
  render?: ChannelDefinition['render'];
  downloadMedia?: ChannelSurface['downloadMedia'];
};

let flow: Awaited<ReturnType<typeof startChannelFlow>>;
let seams: Seams;
const disconnect: Array<() => void> = [];
let update = 9000;

/** Telegram under another name, its seams the ones the test set. */
const registerLab = (args: {
  kind: string;
  oneToOne: boolean;
}): WebhookDriver => {
  const base = telegramChannel({
    call: flow.kinds.call,
    webhookKey: TELEGRAM_WEBHOOK_KEY,
    webhookUrl: 'https://example.com/hooks',
  });
  const [first, ...rest] = base.surfaces
    .filter(({ audience }) => {
      return args.oneToOne || audience === 'many';
    })
    .map((surface): ChannelSurface => {
      return {
        ...surface,
        downloadMedia: (media) => {
          return (seams.downloadMedia ?? surface.downloadMedia)!(media);
        },
      };
    });
  disconnect.push(
    registerChannelKind({
      ...base,
      kind: args.kind,
      surfaces: [first, ...rest],
      parse: (event) => {
        return (seams.parse ?? base.parse)(event);
      },
      handle: () => {
        return seams.handling;
      },
      render: (answer) => {
        return seams.render ? seams.render(answer) : answer.text;
      },
    })
  );
  return webhookDriver({
    ...telegram,
    kind: args.kind,
    message: (message) => {
      const request = telegram.message(message);
      return {
        ...request,
        path: request.path.replace('/telegram/', `/${args.kind}/`),
      };
    },
  });
};

let lab: WebhookDriver;
let rooms: WebhookDriver;

beforeAll(async () => {
  flow = await startChannelFlow({ prefix: 'chseams' });
  lab = registerLab({ kind: 'lab', oneToOne: true });
  rooms = registerLab({ kind: 'rooms', oneToOne: false });
});

afterAll(async () => {
  await flow.stop();
  for (const remove of disconnect) remove();
});

beforeEach(() => {
  flow.reset();
  seams = { handling: { type: 'answer' } };
});

const send = (request: HookRequest) => {
  const sent = testClient.post(request.path).type('application/json');
  for (const [name, value] of Object.entries(request.headers)) {
    sent.set(name, value);
  }
  return sent.send(request.body);
};

/** An update with these message fields over a private one's. */
const sendMessage = (args: {
  driver: WebhookDriver;
  account: number;
  channelId: string;
  message: Record<string, unknown>;
}) => {
  update += 1;
  const { account, channelId, driver } = args;
  const request = driver.message({
    account,
    channelId,
    person: 42,
    id: update,
    text: 'hi',
  });
  const body = JSON.parse(request.body) as { message: object };
  return send({
    ...request,
    body: JSON.stringify({
      ...body,
      message: { ...body.message, ...args.message },
    }),
  });
};

/** Lets every waiting attempt of a queue run now, until the events settle. */
const settledInHaste = async (args: { channelId: string; queue: string }) => {
  const channel = await db.Channel.findOne({
    where: { publicId: args.channelId },
    rejectOnEmpty: true,
  });
  await pollUntil({
    read: async () => {
      await db.QueueItem.update(
        { availableAt: new Date() },
        { where: { queue: args.queue, leaseExpiresAt: null } }
      );
      return db.ChannelInbound.count({
        where: { channelId: channel.id as number, status: 'pending' },
      });
    },
    done: (pending) => {
      return pending === 0;
    },
  });
  return settledOutcomes({ channelId: args.channelId, events: 1 });
};

/** A server that answers every request with one JSON body. */
const startJsonServer = async (body: object) => {
  const server = createServer((_, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/convert`,
    close: () => {
      return new Promise((resolve) => {
        server.close(resolve);
      });
    },
  };
};

const endOf = async (args: { channelId: string; events?: number }) => {
  const outcomes = await settledOutcomes({ events: 1, ...args });
  return outcomes.map(({ status, reason, code }) => {
    return [status, reason ?? code];
  });
};

const texts = () => {
  return flow.posts(lab).map(({ text }) => {
    return text;
  });
};

describe('what a kind makes of a message', () => {
  test('answers the kind’s own text, and runs nothing', async () => {
    seams.handling = { type: 'reply', text: 'Welcome' };
    const { channelId, write } = await flow.connect({ driver: lab });

    await write({ text: '/start' });

    expect(await endOf({ channelId })).toEqual([['answered', null]]);
    expect(texts()).toEqual(['Welcome']);
    expect(flow.modelRequests).toEqual([]);
  });

  test('leaves alone what the kind ignores, and what says nothing', async () => {
    const { channelId, write } = await flow.connect({ driver: lab });
    await write({ text: '' });
    await endOf({ channelId });
    seams.handling = { type: 'ignore' };
    await write({ text: 'hi' });

    expect(await endOf({ channelId, events: 2 })).toEqual([
      ['unanswered', 'empty_message'],
      ['unanswered', 'ignored'],
    ]);
    expect(texts()).toEqual([]);
  });

  test('gives the agent the kind’s text and tool context', async () => {
    seams.handling = {
      type: 'answer',
      text: 'as the kind reads it',
      toolContext: { place: 'lab' },
    };
    const { channelId, write } = await flow.connect({ driver: lab });

    await write({ text: 'hi' });

    expect(await endOf({ channelId })).toEqual([['answered', null]]);
    expect(texts()).toEqual(['You said: as the kind reads it']);
  });
});

describe('how a one-shot replies', () => {
  const TOPIC = {
    chat: { id: -500, type: 'supergroup', title: 'Team' },
    is_topic_message: true,
    entities: [{ type: 'mention' }],
  };

  test.each([
    [{ mode: 'none' } as const, 'Filed', 'no_reply', []],
    [{ mode: 'react', emoji: 'ok' } as const, 'Filed', 'empty_answer', []],
    [
      { mode: 'react_or_message', emoji: 'ok' } as const,
      'Filed',
      null,
      ['Filed'],
    ],
    [{ mode: 'message' } as const, 'Filed', null, ['Filed']],
    [{ mode: 'thread' } as const, '', 'empty_answer', []],
  ])('%j to "%s"', async (oneshot, answer, reason, posted) => {
    seams.handling = { type: 'answer', oneshot };
    flow.answerWith(() => {
      return stubCompletion({ content: answer });
    });
    const { channelId, write } = await flow.connect({
      driver: lab,
      default: { action: 'oneshot' },
    });

    await write({ text: 'file it' });

    expect(await endOf({ channelId })).toEqual([
      [reason === null ? 'answered' : 'unanswered', reason],
    ]);
    expect(texts()).toEqual(posted);
  });

  test('opens a thread named after a long message', async () => {
    const connected = await flow.connect({
      driver: lab,
      default: { action: 'oneshot' },
    });

    await sendMessage({
      driver: lab,
      ...connected,
      message: { ...TOPIC, text: 'x'.repeat(200) },
    });

    expect(await endOf(connected)).toEqual([['answered', null]]);
    const opened = flow.kinds.requests.find(({ method }) => {
      return method === 'createForumTopic';
    });
    expect(opened?.payload).toEqual({
      chat_id: '-500',
      name: `${'x'.repeat(89)}…`,
    });
  });

  test('announces the reply a provider refuses, with no address or session', async () => {
    flow.kinds.refuse('sendMessage');
    try {
      const { write } = await flow.connect({
        driver: lab,
        default: { action: 'oneshot' },
      });

      await write({ text: 'file it', person: 4242 });

      const [failed] = await pollUntil({
        read: () => {
          return flow.eventsOf('channels.delivery_failed');
        },
        done: (events) => {
          return events.length > 0;
        },
      });
      expect(failed.data).toMatchObject({ address_id: null, session_id: null });
    } finally {
      flow.kinds.allow('sendMessage');
    }
  });

  test('says nothing of a failure where no reply was asked for', async () => {
    seams.handling = { type: 'answer', oneshot: { mode: 'none' } };
    flow.answerWith(() => {
      return { error: 'not a completion' };
    });
    const { channelId, write } = await flow.connect({
      driver: lab,
      default: { action: 'oneshot' },
    });

    await write({ text: 'file it' });

    const [[status]] = await endOf({ channelId });
    expect(status).toBe('failed');
    expect(texts()).toEqual([]);
  });
});

describe('a kind with no one-to-one conversation', () => {
  test.each(['agent', 'oneshot'])(
    'answers %s with no author actor',
    async (action) => {
      const connected = await flow.connect({
        driver: rooms,
        default: { action },
      });
      const actors = await db.Actor.count();

      await sendMessage({
        driver: rooms,
        ...connected,
        message: {
          chat: { id: -600, type: 'supergroup', title: 'Team' },
          entities: [{ type: 'mention' }],
        },
      });

      expect(await endOf(connected)).toEqual([['answered', null]]);
      // The shared conversation has one; its author has none.
      expect(await db.Actor.count()).toBe(
        actors + (action === 'agent' ? 1 : 0)
      );
    }
  );
});

describe('a fixed text', () => {
  test('is said again once `after_seconds` have passed, in a shared place too', async () => {
    const connected = await flow.connect({
      driver: lab,
      default: {
        action: 'message',
        agent_id: null,
        text: 'Hello',
        repeat: { after_seconds: 60 },
      },
    });
    const say = () => {
      return sendMessage({
        driver: lab,
        ...connected,
        message: {
          chat: { id: -700, type: 'supergroup', title: 'Team' },
          entities: [{ type: 'mention' }],
        },
      });
    };
    await say();
    await endOf(connected);
    await say();
    await endOf({ ...connected, events: 2 });
    await db.Address.update(
      { lastMessageAt: new Date(Date.now() - 61_000) },
      { where: { identifier: 'lab:group:-700' } }
    );
    await say();

    expect(await endOf({ ...connected, events: 3 })).toEqual([
      ['answered', null],
      ['unanswered', 'repeat'],
      ['answered', null],
    ]);
    expect(texts()).toEqual(['Hello', 'Hello']);
  });
});

describe('an event the kind cannot read', () => {
  test('is failed and announced once its attempts end', async () => {
    seams.parse = () => {
      throw new Error('unreadable');
    };
    const { channelId, write } = await flow.connect({ driver: lab });

    await write({ text: 'hi' });

    const outcomes = await settledInHaste({
      channelId,
      queue: 'channel_inbound',
    });
    expect(outcomes).toMatchObject([
      { status: 'failed', code: 'INTERNAL_ERROR' },
    ]);
    const refused = await pollUntil({
      read: () => {
        return flow.eventsOf('channels.turn_refused');
      },
      done: (events) => {
        return events.length > 0;
      },
    });
    expect(refused[0].data).toMatchObject({
      surface: null,
      message_id: null,
      address_id: null,
      session_id: null,
    });
    expect(texts()).toEqual([]);
  });

  test('is failed at once where no retry can change it', async () => {
    const connected = await flow.connect({ driver: lab });
    flow.kinds.refuse('createForumTopic');
    try {
      await sendMessage({
        driver: lab,
        ...connected,
        message: {
          chat: { id: -900, type: 'supergroup', title: 'Team' },
          is_topic_message: true,
          entities: [{ type: 'mention' }],
        },
      });

      expect(await endOf(connected)).toEqual([['failed', 'VALIDATION_FAILED']]);
      expect(texts()).toHaveLength(1);
    } finally {
      flow.kinds.allow('createForumTopic');
    }
  });

  test('keeps an address where it is when its new place has one', async () => {
    const connected = await flow.connect({ driver: lab });
    for (const id of [-800, -801]) {
      await sendMessage({
        driver: lab,
        ...connected,
        message: {
          chat: { id, type: 'group' },
          entities: [{ type: 'mention' }],
        },
      });
    }
    await endOf({ ...connected, events: 2 });

    await sendMessage({
      driver: lab,
      ...connected,
      message: { chat: { id: -800, type: 'group' }, migrate_to_chat_id: -801 },
    });

    const ends = await endOf({ ...connected, events: 3 });
    expect(ends[2]).toEqual(['unanswered', 'place_moved']);
    expect(
      await db.Address.count({
        where: { identifier: ['lab:group:-800', 'lab:group:-801'] },
      })
    ).toBe(2);
  });
});

describe('media', () => {
  test.each([
    ['over the limit', { file_id: 'big', mime_type: 'image/png' }, true],
    [
      'of a type nothing reads',
      { file_id: 'zip', mime_type: 'application/zip' },
      false,
    ],
  ])('%s is met with the unreadable line', async (_, document, downloads) => {
    let asked: number | null = null;
    seams.downloadMedia = async ({ maxBytes }) => {
      asked = maxBytes;
      return Buffer.alloc(maxBytes + 1);
    };
    const connected = await flow.connect({ driver: lab });

    await sendMessage({
      driver: lab,
      ...connected,
      message: { text: undefined, document },
    });

    expect(await endOf(connected)).toEqual([['answered', 'unreadable_media']]);
    expect(asked).toBe(downloads ? 25 * 1024 * 1024 : null);
    expect(flow.modelRequests).toEqual([]);
  });

  test('whose converter defers is met with the unreadable line, and deleted', async () => {
    const { project } = flow;
    const converter = await startJsonServer({ status: 'pending' });
    try {
      const toolId = await project.post('/api/v1/tools', {
        project_id: project.projectId,
        name: 'deferring-converter',
        type: 'http',
        execute: { url: converter.url, method: 'POST' },
      });
      await project.post('/api/v1/ingestion-rules', {
        project_id: project.projectId,
        content_type_glob: 'audio/*',
        tool_id: toolId,
        policy_ids: [
          await project.post('/api/v1/policies', {
            name: 'chseams-converter',
            document: {
              statement: [{ effect: 'Allow', action: ['tools:CallTool'] }],
            },
          }),
        ],
      });
      seams.downloadMedia = async () => {
        return Buffer.from('a voice');
      };
      const connected = await flow.connect({ driver: lab });

      await sendMessage({
        driver: lab,
        ...connected,
        message: {
          text: undefined,
          voice: { file_id: 'v', file_name: 'v.ogg' },
        },
      });

      expect(await endOf(connected)).toEqual([
        ['answered', 'unreadable_media'],
      ]);
      expect(texts()).toHaveLength(1);
      expect(await db.File.count({ where: { contentType: 'audio/ogg' } })).toBe(
        0
      );
    } finally {
      await converter.close();
    }
  });
});

describe('citations', () => {
  test('reach the kind named by their source', async () => {
    const { project } = flow;
    const documents = [
      { title: 'Handbook', path: '/lab/handbook.txt', quote: 'open at nine' },
      { path: '/lab/prices.txt', quote: 'costs ten' },
      { path: '/lab/gone.txt', quote: 'closed on Sunday' },
    ];
    const ids: string[] = [];
    for (const { path, quote, title } of documents) {
      const id = await project.post('/api/v1/documents', {
        project_id: project.projectId,
        path,
        title,
        content: `We are told: ${quote} in all.`,
      });
      ids.push(id);
    }
    seams.render = ({ text, citations }) => {
      const names = citations.map(({ sourceName }) => {
        return sourceName;
      });
      return `${text} [${names.sort().join(', ')}]`;
    };
    flow.answerWith(async ({ request }) => {
      // Deleted between the turn that reads it and the answer that cites it.
      await project.admin.delete(`/api/v1/documents/${ids[2]}`);
      const sent = JSON.stringify(request.messages);
      const cited = documents.map(({ quote }) => {
        const before = sent.slice(0, sent.indexOf(quote));
        const ref = [...before.matchAll(/\b(c\d+)\]/g)].at(-1)?.[1];
        return `<cite ref="${ref}" quote="${quote}">${quote}</cite>`;
      });
      return stubCompletion({ content: cited.join(' and ') });
    });
    const { channelId, write } = await flow.connect({
      driver: lab,
      agent: {
        // Retrieval reads what the agent may, never the contact.
        run_as: 'agent',
        policy_ids: [
          await project.post('/api/v1/policies', {
            name: 'chseams-reader',
            document: {
              statement: [
                { effect: 'Allow', action: ['knowledge:SearchKnowledge'] },
              ],
            },
          }),
        ],
        citation_config: { enabled: true },
        knowledge_config: { document_paths: ['/lab/'] },
      },
    });

    await write({ text: 'when and how much?' });

    expect(await endOf({ channelId })).toEqual([['answered', null]]);
    expect(texts()).toEqual([
      'open at nine and costs ten and closed on Sunday [Handbook, prices.txt]',
    ]);
  });

  test('name an attached file, and drop a source deleted before the answer is sent', async () => {
    const { project } = flow;
    const uploaded = await project.admin
      .post('/api/v1/files/upload')
      .attach('file', Buffer.from('ten'), 'invoice.txt')
      .field('project_id', project.projectId);
    expect(uploaded.status).toBe(201);
    seams.render = ({ citations }) => {
      return JSON.stringify(citations);
    };
    const { channelId } = await flow.connect({ driver: lab });
    const channel = await db.Channel.findOne({
      where: { publicId: channelId },
      rejectOnEmpty: true,
    });
    const cites = (source: { document_id?: string; file_id?: string }) => {
      return {
        page: 1,
        page_end: 2,
        answer_span: { start: 0, end: 3 },
        ...source,
      };
    };

    const delivery = await db.ChannelDelivery.create({
      channelId: channel.id as number,
      messageKey: 'cited',
      surface: 'dm',
      payload: {
        type: 'answer',
        target: { place: '42', thread: '' },
        answers: null,
        content: {
          type: 'text',
          text: 'ten',
          citations: [
            cites({ file_id: uploaded.body.id }),
            cites({ file_id: 'file_gone000000000000' }),
            cites({ document_id: 'doc_gone0000000000000' }),
          ],
        },
      },
    });
    await enqueue({
      queue: deliveryQueue,
      payload: { delivery_id: delivery.id },
    });

    const posted = await pollUntil({
      read: texts,
      done: (sent) => {
        return sent.length > 0;
      },
    });
    expect(posted).toEqual([
      JSON.stringify([
        { start: 0, end: 3, sourceName: 'invoice.txt', page: 1, pageEnd: 2 },
      ]),
    ]);
  });
});

describe('GET /hooks/channels/{kind}', () => {
  test('reads the first of a repeated query parameter, and an absent body', async () => {
    const answered = await testClient.get(
      '/hooks/channels/slack?challenge=a&challenge=b'
    );

    expect(answered.status).toBe(401);
  });
});
