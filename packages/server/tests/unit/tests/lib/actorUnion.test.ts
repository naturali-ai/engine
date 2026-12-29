import { db } from 'src/db';
import { findActor, followActor } from 'src/lib/actorResolution';

import {
  holdingsOf,
  joinActors,
  ownOfEach,
  settleUnions,
  startUnionProject,
  type UnionProject,
} from '../../fixtures/actorUnions';

const actorRow = (publicId: string) => {
  return db.Actor.findOne({ where: { publicId }, rejectOnEmpty: true });
};

const caseRow = (publicId: string) => {
  return db.PlaybookCase.findOne({
    where: { publicId },
    include: [{ model: db.Actor, as: 'actor' }],
    rejectOnEmpty: true,
  });
};

const joined = { status: 'joined' };

let project: UnionProject;

beforeAll(async () => {
  process.env.PLAYBOOK_WORKER_DISABLED = 'true';
  process.env.ACTOR_UNION_WORKER_DISABLED = 'true';
  project = await startUnionProject({ prefix: 'actorunion' });
});

afterAll(async () => {
  delete process.env.PLAYBOOK_WORKER_DISABLED;
  delete process.env.ACTOR_UNION_WORKER_DISABLED;
  await project.close();
});

describe('the signpost', () => {
  test('keeps its id and where it leads, and nothing of the person', async () => {
    const from = await project.actor({
      external_id: 'someone@example.com',
      instructions: 'calls themselves Zed',
    });
    const into = await project.actor();
    await db.Actor.update(
      { tags: { city: 'somewhere' }, systemTags: { plan: 'free' } },
      { where: { publicId: from } }
    );

    expect(await joinActors({ from, into, shape: 'chat' })).toEqual(joined);

    const { mergedIntoId, name, externalId, instructions, tags, systemTags } =
      await actorRow(from);
    expect(mergedIntoId).toBe((await actorRow(into)).id);
    expect({ name, externalId, instructions, tags, systemTags }).toEqual({
      name: '',
      externalId: null,
      instructions: null,
      tags: null,
      systemTags: {},
    });
  });

  test('read as the actor it leads to is joined in turn is followed to the end', async () => {
    const [first, second, third] = [
      await project.actor(),
      await project.actor(),
      await project.actor(),
    ];
    // Two reads, one before the second union and one after, see this.
    const lead = async (args: { from: string; into: string }) => {
      const { id: mergedIntoId } = await actorRow(args.into);
      await db.Actor.update(
        { mergedIntoId },
        { where: { publicId: args.from } }
      );
    };
    await lead({ from: first, into: second });
    await lead({ from: second, into: third });

    const found = await findActor({ where: { publicId: first } });
    expect(found?.publicId).toBe(third);
    const followed = await followActor(await actorRow(first));
    expect(followed?.publicId).toBe(third);
  });

  test('is repointed when the actor it leads to is joined in turn', async () => {
    const [first, second, third] = [
      await project.actor(),
      await project.actor(),
      await project.actor(),
    ];
    await joinActors({ from: first, into: second, shape: 'chat' });
    await joinActors({ from: second, into: third, shape: 'accounts' });

    const { id } = await actorRow(third);
    expect((await actorRow(first)).mergedIntoId).toBe(id);
    expect((await actorRow(second)).mergedIntoId).toBe(id);
    expect((await project.api().get(`/api/v1/actors/${first}`)).body.id).toBe(
      third
    );
  });

  test('goes with the actor it leads to', async () => {
    const [from, into] = [await project.actor(), await project.actor()];
    await joinActors({ from, into, shape: 'chat' });

    const res = await project.api().delete(`/api/v1/actors/${into}`);

    expect(res.status).toBe(200);
    expect(await db.Actor.count({ where: { publicId: [from, into] } })).toBe(0);
  });
});

describe.each(['chat', 'accounts'] as const)('a union of %s', (shape) => {
  test('every row the actor held is the other’s, or gone', async () => {
    const clientId = await project.oauthClient();
    const held = await ownOfEach({ project, clientId });
    const into = await project.actor();
    const said = shape === 'accounts' ? 1 : undefined;

    expect(await joinActors({ from: held.actorId, into, shape })).toEqual(
      joined
    );
    expect(await settleUnions()).toBe(0);

    expect(await holdingsOf(held.actorId)).toEqual({});
    expect(await holdingsOf(into)).toEqual({
      'Actor.mergedIntoId': 1,
      'PlaybookCase.actorId': 2,
      'Memory.actorId': 1,
      ...(said && {
        'Session.actorId': 1,
        'Conversation.actorId': 1,
        'ConversationMessage.actorId': 1,
        'OauthConnection.actorId': 1,
      }),
      'ActorIdentity.actorId': 1,
    });
    const sessionStatus = (
      await project.api().get(`/api/v1/sessions/${held.sessionId}`)
    ).status;
    expect(sessionStatus).toBe(shape === 'chat' ? 404 : 200);
  });

  test('the actors it owned are owned by the other, in its transaction', async () => {
    const [from, into, owned, alsoOwned] = [
      await project.actor(),
      await project.actor(),
      await project.actor(),
      await project.actor(),
    ];
    const own = (actor: string, owner: string) => {
      return project
        .api()
        .patch(`/api/v1/actors/${actor}`)
        .send({ owner_actor_id: owner });
    };
    expect((await own(owned, from)).status).toBe(200);
    expect((await own(alsoOwned, into)).status).toBe(200);

    expect(await joinActors({ from, into, shape })).toEqual(joined);

    const { id } = await actorRow(into);
    expect((await actorRow(owned)).ownerId).toBe(id);
    expect((await actorRow(alsoOwned)).ownerId).toBe(id);
    expect((await actorRow(from)).ownerId).toBeNull();
  });

  test('a repeat answers that it is done and writes nothing', async () => {
    const [from, into] = [await project.actor(), await project.actor()];
    await joinActors({ from, into, shape });
    await settleUnions();

    expect(await joinActors({ from, into, shape })).toEqual({
      status: 'already_joined',
    });
    expect(await db.QueueItem.count({ where: { queue: 'actor_unions' } })).toBe(
      0
    );
  });

  test('a case kept per actor is found, not opened again', async () => {
    const [from, into] = [await project.actor(), await project.actor()];
    const { perActor } = project.playbooks;
    const caseId = await project.openCase({
      playbookId: perActor,
      actorId: from,
      subject: null,
    });

    await joinActors({ from, into, shape });

    for (const actorId of [into, from]) {
      expect(
        await project.openCase({
          playbookId: perActor,
          actorId,
          subject: null,
          reuse: true,
        })
      ).toBe(caseId);
    }
    expect((await caseRow(caseId)).subject).toBe(into);
  });

  test('where both hold a case on one subject, the staying one is reused though it is newer', async () => {
    const [from, into] = [await project.actor(), await project.actor()];
    const { keyed } = project.playbooks;
    const same = { playbookId: keyed, reuse: true };
    const older = await project.openCase({ ...same, actorId: from });
    const newer = await project.openCase({ ...same, actorId: into });

    await joinActors({ from, into, shape });

    expect(await project.openCase({ ...same, actorId: into })).toBe(newer);
    const moved = await caseRow(older);
    expect(moved.actor?.publicId).toBe(into);
    expect(moved.subject).toBe('june');
  });

  test('an upstream left out is the staying actor’s case though it is newer', async () => {
    const [from, into] = [await project.actor(), await project.actor()];
    const { company, reading } = project.playbooks;
    await project.openCase({ playbookId: company, actorId: from });
    const own = await project.openCase({ playbookId: company, actorId: into });

    await joinActors({ from, into, shape });

    const caseId = await project.openCase({
      playbookId: reading,
      actorId: into,
      reuse: true,
    });
    const res = await project.api().get(`/api/v1/playbook-cases/${caseId}`);
    expect(res.body.upstreams).toEqual({ company: own });
  });
});
