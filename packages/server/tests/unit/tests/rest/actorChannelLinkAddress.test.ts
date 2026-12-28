import { db } from 'src/db';
import { SYSTEM_FILE_RELEASES } from 'src/lib/systemFileRelease';

import { sessionOf } from '../../fixtures/channels/channelFlow';
import {
  documentsOf,
  erasuresDone,
  holdErasures,
} from '../../fixtures/channels/erasures';
import {
  INVALID,
  startLinkFlow,
  storedLink,
} from '../../fixtures/channels/linkFlow';

/** What a link does to the address it binds, and to what the address held. */

const HELD =
  'This chat is already linked to another account, so nothing changed. To unlink it, write UNLINK here. Then ask the app for a new code.';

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
      'This chat is already linked to “Ana”. To unlink it, write UNLINK here.',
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
    await chat.say(
      await link.codeFor({
        actorId,
        channelId: chat.channelId,
        bringCases: false,
      })
    );
    expect(await link.statusOf(`/api/v1/sessions/${session.publicId}`)).toBe(
      200
    );
    await chat.say('yes');
    await erasuresDone();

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

  test('is linked whole or not at all when the process fails while it binds', async () => {
    const chat = await link.startChat();
    await chat.say('hello');
    const minted = (await link.addressOf(chat.identifier)).actor_id;
    const actorId = await link.createActor({ name: 'Ana' });
    await chat.say(
      await link.codeFor({
        actorId,
        channelId: chat.channelId,
        bringCases: false,
      })
    );
    const write = db.ChannelDelivery.bulkCreate.bind(db.ChannelDelivery);
    const boundTo: string[] = [];
    const create = jest
      .spyOn(db.ChannelDelivery, 'bulkCreate')
      .mockRejectedValueOnce(new Error('the database went away'))
      .mockImplementationOnce(async (...args) => {
        // What the failed attempt left, read outside the next one.
        boundTo.push((await link.addressOf(chat.identifier)).actor_id);
        return write(...args);
      });
    try {
      expect(await chat.say('yes')).toEqual([
        'Done. This chat is linked to “Ana”. To unlink it, write UNLINK here.',
      ]);
    } finally {
      create.mockRestore();
    }
    await erasuresDone();

    expect(boundTo).toEqual([minted]);
    expect((await link.addressOf(chat.identifier)).actor_id).toBe(actorId);
    expect(await link.statusOf(`/api/v1/actors/${minted}`)).toBe(404);
  });

  test('new to the channel is linked by its first yes, and told so', async () => {
    const chat = await link.startChat();
    const actorId = await link.createActor({ name: 'Ana' });
    await chat.say(await link.codeFor({ actorId, channelId: chat.channelId }));

    expect(await chat.say('yes')).toEqual([
      'Done. This chat is linked to “Ana”. To unlink it, write UNLINK here.',
    ]);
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

describe('a link whose process died right after the yes', () => {
  let release: () => Promise<void>;

  beforeEach(async () => {
    release = await holdErasures();
  });

  /** Two channels one person wrote on, linked from the first, nothing erased. */
  const linked = async () => {
    const chat = await link.startChat();
    const sibling = await link.startChat({
      person: Number(chat.identifier.split(':')[2]),
    });
    await chat.say('hello there');
    await sibling.say('hello there');
    const minted: string = (await link.addressOf(chat.identifier)).actor_id;
    const sessions = await Promise.all(
      [chat, sibling].map(async ({ channelId }) => {
        return (await sessionOf({ channelId })).publicId;
      })
    );
    const documents = await Promise.all(sessions.map(documentsOf));
    const actorId = await link.createActor({ name: 'Ana' });
    await chat.say(
      await link.codeFor({
        actorId,
        channelId: chat.channelId,
        bringCases: false,
      })
    );
    expect(await chat.say('yes')).toEqual([
      'Done. This chat is linked to “Ana”. To unlink it, write UNLINK here.',
    ]);
    expect((await link.addressOf(chat.identifier)).actor_id).toBe(actorId);
    expect(await storedLink(actorId)).toMatchObject({ status: 'spent' });
    expect(await link.statusOf(`/api/v1/actors/${minted}`)).toBe(200);
    flow.reset();
    return { chat, sibling, minted, sessions, documents, actorId };
  };

  const expectErased = async (
    left: Pick<Awaited<ReturnType<typeof linked>>, 'sessions' | 'documents'>
  ) => {
    for (const id of left.sessions) {
      expect(await link.statusOf(`/api/v1/sessions/${id}`)).toBe(404);
    }
    for (const count of left.documents) expect(await count()).toBe(0);
  };

  test('is erased by the queue alone, and a repeat of it takes nothing said since', async () => {
    const left = await linked();
    expect(await left.chat.say('hi')).toEqual(['You said: hi']);
    const { publicId } = await sessionOf({ channelId: left.chat.channelId });
    await db.sequelize.query(
      `INSERT INTO queue_items (public_id, queue, payload, available_at, attempts, failures, created_at, updated_at)
        SELECT 'qitem_again', queue, payload, available_at, 0, 0, now(), now()
        FROM queue_items WHERE queue = 'channel_erasures'`
    );
    await release();
    await erasuresDone();

    await expectErased(left);
    expect(await link.statusOf(`/api/v1/actors/${left.minted}`)).toBe(404);
    expect(await link.statusOf(`/api/v1/sessions/${publicId}`)).toBe(200);
    expect(await link.statusOf(`/api/v1/actors/${left.actorId}`)).toBe(200);
    expect(await left.chat.say('still me')).toEqual(['You said: still me']);
    expect(JSON.stringify(flow.modelRequests.at(-1))).toContain('You said: hi');
  });

  test('is never carried on by the chat, nor by the person’s other channel', async () => {
    const left = await linked();
    for (const chat of [left.chat, left.sibling]) {
      expect(await chat.say('hi')).toEqual(['You said: hi']);
      const session = await sessionOf({ channelId: chat.channelId });
      const read = await flow.project.admin.get(
        `/api/v1/sessions/${session.publicId}`
      );
      expect(left.sessions).not.toContain(session.publicId);
      expect(read.body.actor_id).toBe(left.actorId);
    }
    expect(JSON.stringify(flow.modelRequests)).not.toContain('hello there');
    await release();
    await erasuresDone();

    await expectErased(left);
  });

  test('is erased though the account was deleted since', async () => {
    const left = await linked();
    await flow.project.admin.delete(`/api/v1/actors/${left.actorId}`);
    await release();
    await erasuresDone();

    await expectErased(left);
    expect(await link.statusOf(`/api/v1/actors/${left.minted}`)).toBe(404);
  });

  test('is erased though the channel was deleted since', async () => {
    const left = await linked();
    const res = await flow.project.admin.delete(
      `/api/v1/channels/${left.chat.channelId}`
    );
    expect(res.status).toBe(204);
    await release();
    await erasuresDone();

    await expectErased(left);
    expect(await link.statusOf(`/api/v1/actors/${left.minted}`)).toBe(404);
    expect((await link.addressOf(left.chat.identifier)).actor_id).toBe(
      left.actorId
    );
  });

  test('leaves the actor its operator gave the address back to', async () => {
    const left = await linked();
    const { id } = await link.addressOf(left.chat.identifier);
    const res = await flow.project.admin
      .patch(`/api/v1/addresses/${id}`)
      .send({ actor_id: left.minted });
    expect(res.status).toBe(200);
    await release();
    await erasuresDone();

    await expectErased(left);
    expect(await link.statusOf(`/api/v1/actors/${left.minted}`)).toBe(200);
  });

  test('is erased though the erasure fails halfway', async () => {
    const left = await linked();
    const fail = jest
      .spyOn(SYSTEM_FILE_RELEASES, 'conversations')
      .mockRejectedValueOnce(new Error('the process died'));
    try {
      await release();
      await erasuresDone();
    } finally {
      fail.mockRestore();
    }

    await expectErased(left);
    expect(await link.statusOf(`/api/v1/actors/${left.minted}`)).toBe(404);
  });
});

test('a session opening as its address changes hands is opened by who speaks since', async () => {
  const chat = await link.startChat();
  const actorId = await link.createActor();
  const { id } = await flow.project.admin
    .post('/api/v1/addresses')
    .send({
      project_id: flow.project.projectId,
      identifier: chat.identifier,
    })
    .then((res) => {
      return res.body;
    });
  const update = db.ChannelConversation.update.bind(db.ChannelConversation);
  const opening = jest
    .spyOn(db.ChannelConversation, 'update')
    .mockImplementationOnce(async (...args) => {
      const res = await flow.project.admin
        .patch(`/api/v1/addresses/${id}`)
        .send({ actor_id: actorId });
      expect(res.status).toBe(200);
      return update(...args);
    });
  try {
    expect(await chat.say('hello')).toEqual(['You said: hello']);
  } finally {
    opening.mockRestore();
  }
  await erasuresDone();

  const own = await db.Session.findAll({
    where: { systemTags: { channel: chat.channelId, address: id } },
    include: [{ model: db.Actor, as: 'actor' }],
  });
  expect(
    own.map(({ actor }) => {
      return actor?.publicId;
    })
  ).toEqual([actorId]);
});
