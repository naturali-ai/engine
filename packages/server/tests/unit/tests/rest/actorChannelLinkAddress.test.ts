import { db } from 'src/db';
import { finishAbandonedLinks } from 'src/lib/channelLinkErasure';
import { purgeChannelLinks } from 'src/lib/channelLinks';

import { sessionOf } from '../../fixtures/channels/channelFlow';
import {
  DECLINED,
  INVALID,
  startLinkFlow,
  storedLink,
} from '../../fixtures/channels/linkFlow';

/** What a link does to the address it binds, and to what the address held. */

const HOUR_MS = 60 * 60 * 1000;
const HELD =
  'This chat is already linked to another account, so nothing changed. Unlink it there first, then ask the app for a new code.';

let link: Awaited<ReturnType<typeof startLinkFlow>>;
let flow: typeof link.flow;

beforeAll(async () => {
  link = await startLinkFlow({ prefix: 'chlinkaddr' });
  flow = link.flow;
});

afterAll(async () => {
  await link.stop();
});

beforeEach(() => {
  flow.reset();
});

describe('an address', () => {
  const bind = async (identifier: string, actorId: string) => {
    return flow.project.post('/api/v1/addresses', {
      project_id: flow.project.projectId,
      identifier,
      actor_id: actorId,
    });
  };

  test('bound to another actor is never moved, and the answer names nobody', async () => {
    const chat = await link.startChat();
    const holder = await link.createActor({ name: 'Holder Person' });
    await bind(chat.identifier, holder);
    const actorId = await link.createActor({ name: 'Asking Person' });
    const code = await link.codeFor({ actorId, channelId: chat.channelId });

    expect(await chat.say(code)).toEqual([HELD]);
    expect(await chat.say('yes')).toEqual(['You said: yes']);
    expect((await link.addressOf(chat.identifier)).actor_id).toBe(holder);
    expect(await chat.say(code)).toEqual([INVALID]);
  });

  test('bound to another actor while its person was asked is not moved', async () => {
    const chat = await link.startChat();
    const actorId = await link.createActor();
    await chat.say(await link.codeFor({ actorId, channelId: chat.channelId }));
    const holder = await link.createActor();
    await bind(chat.identifier, holder);

    expect(await chat.say('yes')).toEqual([HELD]);
    expect((await link.addressOf(chat.identifier)).actor_id).toBe(holder);
  });

  test('already the actor’s own is told so, and its conversation kept', async () => {
    const chat = await link.startChat();
    const actorId = await link.createActor({ name: 'Ana' });
    await bind(chat.identifier, actorId);
    await chat.say('hello');
    const session = await sessionOf({ channelId: chat.channelId });
    const code = await link.codeFor({ actorId, channelId: chat.channelId });

    expect(await chat.say(code)).toEqual([
      'This chat is already linked to “Ana”.',
    ]);
    expect(await link.statusOf(`/api/v1/sessions/${session.publicId}`)).toBe(
      200
    );
  });

  test('is bound to no actor deleted before the yes', async () => {
    const chat = await link.startChat();
    const actorId = await link.createActor();
    await chat.say(await link.codeFor({ actorId, channelId: chat.channelId }));
    expect(
      (await flow.project.admin.delete(`/api/v1/actors/${actorId}`)).status
    ).toBeLessThan(300);

    // The question went with the actor, so the yes answers nothing.
    expect(await chat.say('yes')).toEqual(['You said: yes']);
    expect((await link.addressOf(chat.identifier)).actor_id).not.toBe(actorId);
  });

  test('is asked about no actor deleted before the code was sent', async () => {
    const chat = await link.startChat();
    const actorId = await link.createActor();
    const code = await link.codeFor({ actorId, channelId: chat.channelId });
    await flow.project.admin.delete(`/api/v1/actors/${actorId}`);

    expect(await chat.say(code)).toEqual([INVALID]);
  });

  test('keeps nothing of the actor created for it, and its own action', async () => {
    const chat = await link.startChat();
    await chat.say('hello');
    const before = await link.addressOf(chat.identifier);
    await flow.project.admin
      .patch(`/api/v1/addresses/${before.id}`)
      .send({ display_name: 'VIP' });
    const session = await sessionOf({ channelId: chat.channelId });
    const memoryStore = await link.statusOf(
      `/api/v1/actors/${before.actor_id}`
    );
    expect(memoryStore).toBe(200);
    const actorId = await link.createActor();
    await chat.say(await link.codeFor({ actorId, channelId: chat.channelId }));
    expect(await link.statusOf(`/api/v1/sessions/${session.publicId}`)).toBe(
      200
    );
    await chat.say('yes');

    expect(await link.addressOf(chat.identifier)).toMatchObject({
      id: before.id,
      actor_id: actorId,
      display_name: 'VIP',
    });
    expect(await link.statusOf(`/api/v1/sessions/${session.publicId}`)).toBe(
      404
    );
    expect(await link.statusOf(`/api/v1/actors/${before.actor_id}`)).toBe(404);
  });

  test('is linked whole when the process fails between the bind and the erasure', async () => {
    const chat = await link.startChat();
    await chat.say('hello');
    const minted = (await link.addressOf(chat.identifier)).actor_id;
    const actorId = await link.createActor({ name: 'Ana' });
    await chat.say(await link.codeFor({ actorId, channelId: chat.channelId }));
    const destroy = jest
      .spyOn(db.ChannelConversation, 'destroy')
      .mockRejectedValueOnce(new Error('the database went away'));
    try {
      expect(await chat.say('yes')).toEqual([
        'Done. This chat is linked to “Ana”.',
      ]);
    } finally {
      destroy.mockRestore();
    }

    expect((await link.addressOf(chat.identifier)).actor_id).toBe(actorId);
    expect(await link.statusOf(`/api/v1/actors/${minted}`)).toBe(404);
  });

  test('released by its operator before the erasure ended is not told it is linked', async () => {
    const chat = await link.startChat();
    await chat.say('hello');
    const minted = (await link.addressOf(chat.identifier)).actor_id;
    const actorId = await link.createActor();
    await chat.say(await link.codeFor({ actorId, channelId: chat.channelId }));
    const destroy = jest
      .spyOn(db.ChannelConversation, 'destroy')
      .mockImplementationOnce(async () => {
        await db.Address.update(
          { actorId: null, actorBound: false },
          { where: { identifier: chat.identifier } }
        );
        throw new Error('the database went away');
      });
    try {
      expect(await chat.say('yes')).toEqual([DECLINED]);
    } finally {
      destroy.mockRestore();
    }

    expect((await link.addressOf(chat.identifier)).actor_id).toBeNull();
    expect(await link.statusOf(`/api/v1/actors/${minted}`)).toBe(404);
  });

  test('new to the channel is told it is linked when the process fails after the bind', async () => {
    const chat = await link.startChat();
    const actorId = await link.createActor({ name: 'Ana' });
    await chat.say(await link.codeFor({ actorId, channelId: chat.channelId }));
    const create = jest
      .spyOn(db.ChannelDelivery, 'bulkCreate')
      .mockImplementationOnce(async () => {
        // A sweep meanwhile leaves the link to the yes, still to be handled.
        await finishAbandonedLinks();
        throw new Error('the database went away');
      });
    try {
      expect(await chat.say('yes')).toEqual([
        'Done. This chat is linked to “Ana”.',
      ]);
    } finally {
      create.mockRestore();
    }

    expect(flow.modelRequests).toHaveLength(0);
    expect((await link.addressOf(chat.identifier)).actor_id).toBe(actorId);
  });

  test('unlinked is released: the next message is a stranger’s, and the account keeps its own', async () => {
    const chat = await link.startChat();
    const actorId = await link.createActor();
    await chat.say(await link.codeFor({ actorId, channelId: chat.channelId }));
    await chat.say('yes');
    const { id } = await link.addressOf(chat.identifier);
    const res = await flow.project.admin
      .patch(`/api/v1/addresses/${id}`)
      .send({ actor_id: null });
    expect(res.body.actor_id).toBeNull();
    await chat.say('hello');

    const after = (await link.addressOf(chat.identifier)).actor_id;
    expect(after).not.toBe(actorId);
    expect(after).not.toBeNull();
    expect(await link.statusOf(`/api/v1/actors/${actorId}`)).toBe(200);
    // Released, it links again.
    const code = await link.codeFor({
      actorId: await link.createActor(),
      channelId: chat.channelId,
    });
    expect((await chat.say(code))[0]).toContain('Reply YES');
  });
});

describe('a link whose erasure was given up', () => {
  /** Two channels one person wrote on, bound on the first, nothing erased yet. */
  const abandoned = async () => {
    const chat = await link.startChat();
    const sibling = await link.startChat({
      person: Number(chat.identifier.split(':')[2]),
    });
    await chat.say('hello');
    await sibling.say('hello');
    const minted: string = (await link.addressOf(chat.identifier)).actor_id;
    const sessions = await Promise.all(
      [chat, sibling].map(async ({ channelId }) => {
        return (await sessionOf({ channelId })).publicId;
      })
    );
    const actorId = await link.createActor({ name: 'Ana' });
    await chat.say(await link.codeFor({ actorId, channelId: chat.channelId }));
    const destroy = jest
      .spyOn(db.ChannelConversation, 'destroy')
      .mockImplementationOnce(async () => {
        await db.ChannelInbound.update(
          { status: 'failed', raw: null },
          { where: { status: 'pending' } }
        );
        throw new Error('the database went away');
      });
    try {
      expect(await chat.say('yes')).toEqual([]);
    } finally {
      destroy.mockRestore();
    }
    expect((await link.addressOf(chat.identifier)).actor_id).toBe(actorId);
    expect(await link.statusOf(`/api/v1/actors/${minted}`)).toBe(200);
    return { chat, sibling, minted, sessions, actorId };
  };

  const expectErased = async (args: { minted: string; sessions: string[] }) => {
    expect(await link.statusOf(`/api/v1/actors/${args.minted}`)).toBe(404);
    for (const id of args.sessions) {
      expect(await link.statusOf(`/api/v1/sessions/${id}`)).toBe(404);
    }
  };

  test('outlives the purge, and is finished by the sweep once', async () => {
    const left = await abandoned();
    await purgeChannelLinks({ now: new Date(Date.now() + 49 * HOUR_MS) });
    expect(await storedLink(left.actorId)).toMatchObject({ status: 'binding' });
    const destroy = jest.spyOn(db.ChannelConversation, 'destroy');
    try {
      await Promise.all([finishAbandonedLinks(), finishAbandonedLinks()]);
      const erasures = destroy.mock.calls.filter(([options]) => {
        return JSON.stringify(options).includes('addressId');
      });
      expect(erasures).toHaveLength(1);
    } finally {
      destroy.mockRestore();
    }

    await expectErased(left);
    expect(await storedLink(left.actorId)).toMatchObject({
      status: 'spent',
      mintedActorPublicId: null,
    });
    expect(await left.chat.say('hi')).toEqual(['You said: hi']);
  });

  test('is finished when the account was deleted meanwhile', async () => {
    const left = await abandoned();
    await flow.project.admin.delete(`/api/v1/actors/${left.actorId}`);
    await finishAbandonedLinks();

    await expectErased(left);
  });

  test('is finished when the channel was deleted meanwhile', async () => {
    const left = await abandoned();
    const res = await flow.project.admin.delete(
      `/api/v1/channels/${left.chat.channelId}`
    );
    expect(res.status).toBe(204);
    await finishAbandonedLinks();

    await expectErased(left);
    expect((await link.addressOf(left.chat.identifier)).actor_id).toBe(
      left.actorId
    );
  });

  test('is erased before the person’s other channel answers, which leaves the chat its own line', async () => {
    const left = await abandoned();

    expect(await left.sibling.say('hi')).toEqual(['You said: hi']);
    await expectErased(left);
    const { publicId } = await sessionOf({ channelId: left.sibling.channelId });
    const session = await flow.project.admin.get(
      `/api/v1/sessions/${publicId}`
    );
    expect(session.body.actor_id).toBe(left.actorId);

    expect(await left.chat.say('hello?')).toEqual([
      'Done. This chat is linked to “Ana”.',
    ]);
    expect(await link.statusOf(`/api/v1/sessions/${publicId}`)).toBe(200);
  });

  test('leaves the actor its operator gave the address back to', async () => {
    const left = await abandoned();
    const { id } = await link.addressOf(left.chat.identifier);
    const res = await flow.project.admin
      .patch(`/api/v1/addresses/${id}`)
      .send({ actor_id: left.minted });
    expect(res.status).toBe(200);
    await finishAbandonedLinks();

    expect(await link.statusOf(`/api/v1/actors/${left.minted}`)).toBe(200);
  });
});
