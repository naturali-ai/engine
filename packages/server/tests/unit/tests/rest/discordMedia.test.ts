import { connectDiscord, postedTo } from '../../fixtures/channels/discordFlow';
import { startChannelFlow } from '../../fixtures/channels/flowSetup';
import { stubCompletion } from '../../fixtures/stubChatProvider';

// The files sent with a Discord message, read from Discord's own hosts.

const CDN = 'https://cdn.discordapp.com/attachments/1/2';

let flow: Awaited<ReturnType<typeof startChannelFlow>>;
/** What the CDN serves, by address; the CDN is not reached from here. */
const files = new Map<string, () => Response>();
const downloads: string[] = [];
const networkFetch = globalThis.fetch;

beforeAll(async () => {
  flow = await startChannelFlow({ prefix: 'discordmedia' });
  const { project } = flow;
  await project.post('/api/v1/ingestion-rules', {
    project_id: project.projectId,
    content_type_glob: 'image/*',
    agent_id: await flow.createModelAgent(),
    policy_ids: [
      await project.post('/api/v1/policies', {
        name: 'discordmedia-converter',
        document: {
          statement: [
            { effect: 'Allow', action: ['agents:CreateAgentGeneration'] },
          ],
        },
      }),
    ],
  });
  // External I/O that cannot run in CI: only Discord's file hosts are answered
  // here, everything else goes out as it would.
  globalThis.fetch = (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!/^https?:\/\/[^/]*(discordapp|attacker)/.test(url)) {
      return networkFetch(input, init);
    }
    downloads.push(url);
    const file = files.get(url);
    return Promise.resolve(file ? file() : new Response('', { status: 404 }));
  };
});

afterAll(async () => {
  globalThis.fetch = networkFetch;
  await flow.stop();
});

beforeEach(() => {
  flow.reset();
  downloads.length = 0;
  let read = 0;
  flow.answerWith(({ request, text }) => {
    if (!JSON.stringify(request.messages).includes('Extract all text')) {
      return stubCompletion({ content: `You said: ${text}` });
    }
    read += 1;
    return stubCompletion({ content: `picture ${read}` });
  });
});

const attachment = (name: string, over: Record<string, unknown> = {}) => {
  const url = `${CDN}/${name}`;
  files.set(url, () => {
    return new Response('bytes');
  });
  return { id: name, filename: name, content_type: 'image/png', url, ...over };
};

test('every attachment reaches the agent, in order, the text as their caption', async () => {
  const discord = await connectDiscord({ flow });
  discord.direct({
    content: 'o que é?',
    attachments: [attachment('a.png'), attachment('b.png')],
  });

  expect(await discord.ends(1)).toEqual([['answered', null]]);
  expect(postedTo(flow)[0].content).toBe(
    'You said: [Image, as read]\npicture 1\n\n[Image, as read]\npicture 2\n\nCaption: o que é?'
  );
});

test('a mention with only an image opens a thread on what was read', async () => {
  const discord = await connectDiscord({ flow });
  const asked = discord.inServer({
    ...discord.naming(),
    attachments: [attachment('c.png')],
  });

  expect(await discord.ends(1)).toEqual([['answered', null]]);
  expect(postedTo(flow)).toMatchObject([
    { channel: asked.id, content: 'You said: [Image, as read]\npicture 1' },
  ]);
});

test.each([
  ['a type nothing reads', { content_type: 'application/zip' }, []],
  ['no type', { content_type: undefined }, []],
  ['a host that is not Discord’s', { url: 'https://attacker.test/x.png' }, []],
  ['no encryption', { url: 'http://cdn.discordapp.com/x.png' }, []],
  ['no address', { url: undefined }, []],
  ['a file that is gone', { url: `${CDN}/gone.png` }, [`${CDN}/gone.png`]],
])('%s is met with the unreadable line', async (_, over, expected) => {
  const discord = await connectDiscord({ flow });
  discord.direct({ content: '', attachments: [attachment('d.png', over)] });

  expect(await discord.ends(1)).toEqual([['answered', 'unreadable_media']]);
  expect(downloads).toEqual(expected);
  expect(postedTo(flow)).toHaveLength(1);
});

test('a file over the limit stops being read at it', async () => {
  let served = 0;
  const chunk = new Uint8Array(1024 * 1024);
  const discord = await connectDiscord({ flow });
  const huge = attachment('huge.png');
  files.set(huge.url, () => {
    return new Response(
      new ReadableStream({
        pull: (controller) => {
          served += 1;
          controller.enqueue(chunk);
        },
      })
    );
  });
  discord.direct({ content: '', attachments: [huge] });

  expect(await discord.ends(1)).toEqual([['answered', 'unreadable_media']]);
  expect(served).toBeGreaterThan(24);
  expect(served).toBeLessThan(40);
});
