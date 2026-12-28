import { db } from 'src/db';
import { uniteActors } from 'src/lib/actorUnion';

import { holdingsOf, settleUnions } from '../../fixtures/actorUnions';
import { sessionOf } from '../../fixtures/channels/channelFlow';
import { documentsOf, erasuresDone } from '../../fixtures/channels/erasures';
import {
  INVALID,
  startLinkFlow,
  storedLink,
} from '../../fixtures/channels/linkFlow';

/** A person's chat on a channel, whose actor is joined into their account. */

let link: Awaited<ReturnType<typeof startLinkFlow>>;
let flow: typeof link.flow;

beforeAll(async () => {
  process.env.ACTOR_UNION_WORKER_DISABLED = 'true';
  link = await startLinkFlow({ prefix: 'unionchannel' });
  flow = link.flow;
});

afterAll(async () => {
  delete process.env.ACTOR_UNION_WORKER_DISABLED;
  await link.stop();
});

beforeEach(() => {
  flow.reset();
});

/** A chat that said something, and the actor minted for its address. */
const startedChat = async () => {
  const chat = await link.startChat();
  await chat.say('hello');
  const { id, actor_id: from } = await link.addressOf(chat.identifier);
  const session = await sessionOf({ channelId: chat.channelId });
  return { chat, addressId: id, from, sessionId: session.publicId };
};

test('a chat’s address is the account’s, and what was said there is erased', async () => {
  const { addressId, chat, from, sessionId } = await startedChat();
  const documents = await documentsOf(sessionId);
  expect(await documents()).toBeGreaterThan(0);
  const into = await link.createActor();

  expect(await uniteActors({ from, into, shape: 'chat' })).toEqual({
    status: 'joined',
  });
  // At once, before anything is erased, the next message is the account's.
  expect(await chat.say('again')).toEqual(['You said: again']);
  expect(await link.addressOf(chat.identifier)).toMatchObject({
    id: addressId,
    actor_id: into,
  });
  const next = await sessionOf({ channelId: chat.channelId });
  expect(next.publicId).not.toBe(sessionId);

  await erasuresDone();
  expect(await settleUnions()).toBe(0);

  expect(await link.statusOf(`/api/v1/sessions/${sessionId}`)).toBe(404);
  expect(await documents()).toBe(0);
  expect(await link.statusOf(`/api/v1/sessions/${next.publicId}`)).toBe(200);
  // The signpost outlives the erasure, and so does whom it leads to.
  expect(await db.Actor.count({ where: { publicId: [from, into] } })).toBe(2);
  expect((await holdingsOf(from))['Session.actorId']).toBe(undefined);
});

test('an account’s chat goes on in the same conversation', async () => {
  const { chat, from, sessionId } = await startedChat();
  const into = await link.createActor();

  await uniteActors({ from, into, shape: 'accounts' });
  await erasuresDone();
  await settleUnions();

  expect(await chat.say('again')).toEqual(['You said: again']);
  const session = await sessionOf({ channelId: chat.channelId });
  expect(session.publicId).toBe(sessionId);
  expect((await link.addressOf(chat.identifier)).actor_id).toBe(into);
});

test('an address released later leaves the account that took it', async () => {
  const { addressId, from } = await startedChat();
  const into = await link.createActor();
  await uniteActors({ from, into, shape: 'chat' });
  await settleUnions();

  const res = await flow.project.admin.delete(`/api/v1/addresses/${addressId}`);
  expect(res.status).toBe(204);
  await erasuresDone();

  expect(await link.statusOf(`/api/v1/actors/${into}`)).toBe(200);
});

test('a code the actor that went asked for links nothing', async () => {
  const asking = await link.createActor();
  const into = await link.createActor();
  const other = await link.startChat();
  const code = await link.codeFor({
    actorId: asking,
    channelId: other.channelId,
  });

  await uniteActors({ from: asking, into, shape: 'accounts' });

  expect(await other.say(code)).toEqual([INVALID]);
  expect((await storedLink(asking)).status).toBe('spent');
});
