import { settledOutcomes } from '../../fixtures/channels/channelFlow';
import {
  connectDiscord,
  discordDriver as driver,
  postedTo,
} from '../../fixtures/channels/discordFlow';
import { startChannelFlow } from '../../fixtures/channels/flowSetup';
import { ledgerClient } from '../../fixtures/ledgers';

// What a contact reads of a turn refused because they cannot pay for it.

const NEUTRAL = 'This assistant can’t reply right now. Please try again later.';

const BOTH = { unpayable: 'Add credit.', unlinked: 'Link this chat.' };

let flow: Awaited<ReturnType<typeof startChannelFlow>>;
let ledgers: ReturnType<typeof ledgerClient>;
let ledgerId: string;
let person = 900;

beforeAll(async () => {
  flow = await startChannelFlow({ prefix: 'chrefusal' });
  const { projectId, adminToken } = flow.project;
  ledgers = ledgerClient({ token: adminToken, projectId });
  ledgerId = (await ledgers.createLedger({ unit: 'credits' })).id;
  await ledgers.account(ledgerId, 'revenue', { min_balance: null });
  await flow.project.post('/api/v1/actor-spend-bindings', {
    project_id: projectId,
    payer: { ledger_id: ledgerId },
    to: 'revenue',
    units_per_usd: '1000',
  });
});

afterAll(async () => {
  await flow.stop();
});

beforeEach(() => {
  flow.reset();
  person += 1;
});

/** Binds the person's chat to an actor of the project's own. */
const link = async (): Promise<string> => {
  const { projectId } = flow.project;
  const actorId = await flow.project.post('/api/v1/actors', {
    project_id: projectId,
    name: `Person ${person}`,
  });
  await flow.project.post('/api/v1/addresses', {
    project_id: projectId,
    identifier: driver.identifier({ account: 0, person }),
    actor_id: actorId,
  });
  return actorId;
};

/** The one line the person reads of a refused turn. */
const lineRead = async (args: {
  default: Record<string, unknown>;
}): Promise<string> => {
  const { channelId, write } = await flow.connect({
    driver,
    default: args.default,
  });
  await write({ text: 'Hi', person });
  const [refused] = await settledOutcomes({ channelId, events: 1 });
  expect(refused).toMatchObject({
    status: 'failed',
    code: 'ACTOR_SPEND_UNPAYABLE',
  });
  expect(flow.modelRequests).toHaveLength(0);
  const posts = flow.posts(driver);
  expect(posts).toHaveLength(1);
  return posts[0].text;
};

describe('a chat linked to no actor', () => {
  test('reads the line for one', async () => {
    expect(await lineRead({ default: { refusal_texts: BOTH } })).toBe(
      BOTH.unlinked
    );
  });

  test('reads it in a place several people share too', async () => {
    // The thread's address is the text channel's: who cannot pay is the author.
    const discord = await connectDiscord({
      flow,
      default: { refusal_texts: BOTH },
    });
    discord.inServer({
      author: { id: String(person), username: 'ana' },
      ...discord.naming('Hi'),
    });

    expect(await discord.ends(1)).toEqual([
      ['failed', 'ACTOR_SPEND_UNPAYABLE'],
    ]);
    expect(postedTo(flow)).toEqual([
      expect.objectContaining({ content: BOTH.unlinked }),
    ]);
  });

  test('reads the one of who cannot pay where it is the only one', async () => {
    const texts = { unpayable: BOTH.unpayable };
    expect(await lineRead({ default: { refusal_texts: texts } })).toBe(
      BOTH.unpayable
    );
  });

  test('reads the neutral line where the owner set none, never the error line', async () => {
    expect(await lineRead({ default: { on_error_text: 'Call us.' } })).toBe(
      NEUTRAL
    );
  });
});

describe('a chat linked to an actor', () => {
  test('is not told to link when the actor never had an account', async () => {
    await link();
    expect(await lineRead({ default: { refusal_texts: BOTH } })).toBe(
      BOTH.unpayable
    );
  });

  test('is not told to link when its account is empty', async () => {
    await ledgers.account(ledgerId, `actor:${await link()}`);
    expect(await lineRead({ default: { refusal_texts: BOTH } })).toBe(
      BOTH.unpayable
    );
  });

  test('reads the neutral line where only the unlinked one is set', async () => {
    await link();
    const texts = { unlinked: BOTH.unlinked };
    expect(await lineRead({ default: { refusal_texts: texts } })).toBe(NEUTRAL);
  });
});

test('the owner’s text is sent as written, whatever the action’s language', async () => {
  expect(
    await lineRead({ default: { language: 'pt-BR', refusal_texts: BOTH } })
  ).toBe(BOTH.unlinked);
});

test('a refusal of the owner’s own reads the neutral line', async () => {
  const actorId = await link();
  await ledgers.account(ledgerId, `actor:${actorId}`, { min_balance: null });
  const { agentId, channelId, write } = await flow.connect({
    driver,
    default: { on_error_text: 'Call us.', refusal_texts: BOTH },
  });
  await flow.project.post('/api/v1/quotas', {
    project_id: flow.project.projectId,
    scope: 'agent',
    metric: 'tokens',
    window: 'calendar_month',
    limit: 1,
    scope_ref: agentId,
  });
  // The first turn uses the window up.
  await write({ text: 'Hi', person });
  await settledOutcomes({ channelId, events: 1 });
  await write({ text: 'Hi again', person });

  const outcomes = await settledOutcomes({ channelId, events: 2 });
  expect(outcomes[1].code).toBe('QUOTA_EXCEEDED');
  expect(flow.posts(driver).at(-1)?.text).toBe(NEUTRAL);
});
