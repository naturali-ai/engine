import { db } from 'src/db';
import { uniteActors } from 'src/lib/actorUnion';
import { detachAddress } from 'src/lib/channelErasure';
import { UNLINK_WORDS } from 'src/lib/channelUnlinkWord';
import type { Transaction } from 'src/lib/dbTransaction';

import {
  holdingsOf,
  joinActors,
  settleUnions,
} from '../../fixtures/actorUnions';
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

  expect(await joinActors({ from, into, shape: 'chat' })).toEqual({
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

  await joinActors({ from, into, shape: 'accounts' });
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
  await joinActors({ from, into, shape: 'chat' });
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

  await joinActors({ from: asking, into, shape: 'accounts' });

  expect(await other.say(code)).toEqual([INVALID]);
  expect((await storedLink(asking)).status).toBe('spent');
});

test.each(['chat', 'accounts'] as const)(
  'an open question of the actor that goes, joined as %s, is dropped',
  async (shape) => {
    const from = await link.createActor();
    const into = await link.createActor();
    const chat = await link.startChat();
    const { channelId, identifier } = chat;
    await chat.say(await link.codeFor({ actorId: from, channelId }));
    await chat.say('yes');
    await chat.say(UNLINK_WORDS.en);
    expect(await db.ChannelUnlinkQuestion.count()).toBe(1);

    expect(await joinActors({ from, into, shape })).toEqual({
      status: 'joined',
    });

    expect(await db.ChannelUnlinkQuestion.count()).toBe(0);
    expect(await chat.say('yes')).toEqual(['You said: yes']);
    expect((await link.addressOf(identifier)).actor_id).toBe(into);
  }
);

describe('in the transaction that gives the address to the account', () => {
  /** What one yes does: the address is `into`'s, then its old actor is too. */
  const linkAndJoin = (args: {
    addressId: string;
    from: string;
    into: string;
  }) => {
    const { addressId, from, into } = args;
    return db.sequelize.transaction(async (transaction: Transaction) => {
      const address = await db.Address.findOne({
        where: { publicId: addressId },
        transaction,
        rejectOnEmpty: true,
      });
      const account = await db.Actor.findOne({
        where: { publicId: into },
        transaction,
        rejectOnEmpty: true,
      });
      await detachAddress({ address, transaction });
      await address.update(
        { actorId: account.id as number, actorBound: true },
        { transaction }
      );
      const outcome = await uniteActors({
        from,
        into,
        shape: 'chat',
        transaction,
      });
      if (outcome.status === 'refused') throw new Error(outcome.reason);
      return outcome;
    });
  };

  test('the actor is joined, though the address is no longer its own', async () => {
    const { addressId, chat, from, sessionId } = await startedChat();
    const into = await link.createActor();

    expect(await linkAndJoin({ addressId, from, into })).toEqual({
      status: 'joined',
    });
    await erasuresDone();
    expect(await settleUnions()).toBe(0);

    expect(await link.statusOf(`/api/v1/sessions/${sessionId}`)).toBe(404);
    expect(await chat.say('again')).toEqual(['You said: again']);
    expect((await link.addressOf(chat.identifier)).actor_id).toBe(into);
    // Its id leads to the account: the erasure of its dialogues spared both.
    const res = await flow.project.admin.get(`/api/v1/actors/${from}`);
    expect(res.body.id).toBe(into);
  });

  test('a refusal leaves the caller to undo its own, and nothing changed', async () => {
    const { addressId, chat, from, sessionId } = await startedChat();
    const into = await link.createActor();
    const policy = await flow.project.admin.post('/api/v1/policies').send({
      document: {
        statement: [
          {
            effect: 'Allow',
            action: ['actors:GetActor'],
            resource: [`srn:project/${flow.project.projectId}/actor/${from}`],
          },
        ],
      },
    });
    expect(policy.status).toBe(201);

    await expect(linkAndJoin({ addressId, from, into })).rejects.toThrow(
      'named_by_policy'
    );
    await erasuresDone();

    expect((await link.addressOf(chat.identifier)).actor_id).toBe(from);
    expect(await link.statusOf(`/api/v1/sessions/${sessionId}`)).toBe(200);
  });
});
