import { Op } from '@ttoss/postgresdb';
import { db } from 'src/db';
import { uniteActors } from 'src/lib/actorUnion';

import {
  holdingsOf,
  runUnions,
  settleUnions,
  startUnionProject,
  type UnionProject,
} from '../../fixtures/actorUnions';

/** What both actors of a union hold of one kind, and what names one by text. */

let project: UnionProject;

beforeAll(async () => {
  process.env.PLAYBOOK_WORKER_DISABLED = 'true';
  process.env.ACTOR_UNION_WORKER_DISABLED = 'true';
  project = await startUnionProject({ prefix: 'unionhold' });
});

afterAll(async () => {
  delete process.env.PLAYBOOK_WORKER_DISABLED;
  delete process.env.ACTOR_UNION_WORKER_DISABLED;
  await project.close();
});

const actorRow = (publicId: string) => {
  return db.Actor.findOne({ where: { publicId }, rejectOnEmpty: true });
};

describe.each(['chat', 'accounts'] as const)('a union of %s', (shape) => {
  test('one membership of each group stays, with the higher role', async () => {
    const [from, into] = [await project.actor(), await project.actor()];
    const group = async (roles: Record<string, string>) => {
      const { id } = await project.created('/api/v1/actor-groups', {
        project_id: project.projectId,
        name: project.unique('group'),
      });
      for (const [actorId, role] of Object.entries(roles)) {
        const res = await project
          .api()
          .put(`/api/v1/actor-groups/${id}/members/${actorId}`)
          .send({ role });
        expect(res.status).toBeLessThan(300);
      }
      return id;
    };
    const groups = [
      await group({ [from]: 'admin', [into]: 'member' }),
      await group({ [from]: 'member', [into]: 'admin' }),
      await group({ [from]: 'member' }),
    ];

    await uniteActors({ from, into, shape });

    const roles = [];
    for (const id of groups) {
      const res = await project.api().get(`/api/v1/actor-groups/${id}/members`);
      roles.push(
        res.body.data.map((member: { actor_id: string; role: string }) => {
          return [member.actor_id, member.role];
        })
      );
    }
    expect(roles).toEqual([
      [[into, 'admin']],
      [[into, 'admin']],
      [[into, 'member']],
    ]);
  });

  test('a quota on the actor limits the one that stays', async () => {
    const [from, into] = [await project.actor(), await project.actor()];
    const { id } = await project.created('/api/v1/quotas', {
      project_id: project.projectId,
      scope: 'actor',
      scope_ref: from,
      metric: 'tokens',
      window: 'calendar_month',
      limit: 5,
    });

    await uniteActors({ from, into, shape });

    const res = await project.api().get(`/api/v1/quotas/${id}`);
    expect(res.body.scope_ref).toBe(into);
  });

  test('a memory says whose it is by its tag too, and was not touched', async () => {
    const [from, into] = [await project.actor(), await project.actor()];
    const id = await project.memory(from);
    // As one learned in a conversation carries.
    await db.Memory.update(
      { systemTags: { actor: from, conversation: 'conv_x' } },
      { where: { publicId: id }, silent: true }
    );
    const read = async () => {
      return (await project.api().get(`/api/v1/memories/${id}`)).body;
    };
    const before = await read();

    await uniteActors({ from, into, shape });

    const after = await read();
    expect(after).toEqual({
      ...JSON.parse(JSON.stringify(before).replaceAll(from, into)),
    });
    const row = await db.Memory.findOne({ where: { publicId: id } });
    expect(row?.systemTags).toEqual({
      actor: into,
      conversation: 'conv_x',
    });
  });

  test('codes that would sign in or link as the actor are of no use', async () => {
    const [from, into] = [await project.actor(), await project.actor()];
    const { id: actorId, projectId } = await actorRow(from);
    const clientId = await project.oauthClient();
    const connectionId = await project.connect({ actorId: from, clientId });
    const connection = await db.OauthConnection.findOne({
      where: { publicId: connectionId },
      rejectOnEmpty: true,
    });
    const expiresAt = new Date(Date.now() + 60_000);
    await db.OauthSignInCode.create({
      codeHash: project.unique('sign-in'),
      projectId,
      oauthConnectionId: connection.id as number,
      actorId: actorId as number,
      actorCreated: false,
      profile: {},
      expiresAt,
    });

    await uniteActors({ from, into, shape });

    expect(
      await db.OauthSignInCode.count({
        where: { actorId: [actorId, (await actorRow(into)).id] as number[] },
      })
    ).toBe(0);
  });

  test('a decision still pending waits on the case, and is answered', async () => {
    const [from, into] = [await project.actor(), await project.actor()];
    const playbookId = await project.playbook({
      nodes: [
        {
          id: 'approve',
          title: 'Approve',
          kind: 'decision',
          final: true,
          inputs: [
            {
              name: 'who',
              schema: { type: 'string' },
              required: true,
              source: { case: 'subject' },
            },
          ],
        },
      ],
      subject: { schema: { type: 'string' } },
    });
    const caseId = await project.openCase({ playbookId, actorId: from });
    const node = async () => {
      const res = await project.api().get(`/api/v1/playbook-cases/${caseId}`);
      return res.body.nodes[0];
    };
    const { decision_id: decisionId } = await node();
    expect(decisionId).toEqual(expect.stringMatching(/^dec_/));

    await uniteActors({ from, into, shape });
    await settleUnions();

    const read = await project.api().get(`/api/v1/decisions/${decisionId}`);
    expect(read.body.status).toBe('pending');
    const answered = await project
      .api()
      .post(`/api/v1/decisions/${decisionId}/answer`)
      .send({ answers: [{ name: 'approval', approved: true }] });
    expect(answered.status).toBe(200);
  });
});

test('what was said in an account’s conversations says whose they are', async () => {
  const [from, into] = [await project.actor(), await project.actor()];
  await project.session(from);
  const said = (actor: string) => {
    return db.Document.count({
      where: { systemTags: { [Op.contains]: { actor } } },
    });
  };
  expect(await said(from)).toBe(1);

  await uniteActors({ from, into, shape: 'accounts' });

  expect([await said(from), await said(into)]).toEqual([0, 1]);
});

test('of two connections of one client, the staying actor’s stays and the other is revoked', async () => {
  const [from, into] = [await project.actor(), await project.actor()];
  const shared = await project.oauthClient();
  const alone = await project.oauthClient();
  const gone = await project.connect({ actorId: from, clientId: shared });
  const kept = await project.connect({ actorId: into, clientId: shared });
  const moved = await project.connect({ actorId: from, clientId: alone });

  await uniteActors({ from, into, shape: 'accounts' });
  await settleUnions();

  const statuses = [];
  for (const id of [gone, kept, moved]) {
    const res = await project.api().get(`/api/v1/oauth-connections/${id}`);
    statuses.push([res.status, res.body.actor_id]);
  }
  expect(statuses).toEqual([
    [404, undefined],
    [200, into],
    [200, into],
  ]);
  expect(await holdingsOf(from)).toEqual({});
});

test('two unions into one actor, and one of it, at once end on one actor', async () => {
  const [a, b, c, last] = [
    await project.actor(),
    await project.actor(),
    await project.actor(),
    await project.actor(),
  ];
  for (const id of [a, b, c]) await project.memory(id);

  const join = (from: string, into: string) => {
    return uniteActors({ from, into, shape: 'accounts' });
  };
  await Promise.all([join(a, c), join(b, c), join(c, last)]);
  // One that lost the race was refused: asked again, on where it leads now.
  for (const id of [a, b]) await join(id, last);
  await runUnions();
  await settleUnions();

  for (const id of [a, b, c]) expect(await holdingsOf(id)).toEqual({});
  const held = await holdingsOf(last);
  expect(held['Memory.actorId']).toBe(3);
  expect(held['Actor.mergedIntoId']).toBe(3);
});
