import { db } from 'src/db';
import {
  currentAuthority,
  currentToolContext,
  readWorkAuthority,
  servesCurrentActor,
} from 'src/lib/actorAuthority';
import type { Transaction } from 'src/lib/dbTransaction';
import {
  enqueueIngestion,
  ingestionQueue,
  toIngestionTask,
} from 'src/lib/documentIngestionQueue';
import { claimItems } from 'src/lib/queue';
import { resolveDispatchAuthority } from 'src/lib/tasksDispatchAuthority';
import {
  type AuthorityCap,
  type AuthorityGrant,
  serializeWorkAuthority,
  type WorkAuthority,
} from 'src/lib/workAuthority';

import {
  joinActors,
  startUnionProject,
  type UnionProject,
} from '../../fixtures/actorUnions';

/**
 * An authority or a tool context kept from before a union: every place in it
 * that decides access names the actor that stays, and who started the work
 * keeps its id.
 */

let project: UnionProject;
let from: string;
let into: string;
let other: string;

beforeAll(async () => {
  process.env.ACTOR_UNION_WORKER_DISABLED = 'true';
  project = await startUnionProject({ prefix: 'unionauthority' });
  from = await project.actor();
  into = await project.actor();
  other = await project.actor();
  await joinActors({ from, into, shape: 'accounts' });
});

afterAll(async () => {
  delete process.env.ACTOR_UNION_WORKER_DISABLED;
  await project.close();
});

const agentGrant = (actor: string): AuthorityGrant => {
  return {
    holder: 'resource',
    carrier: 'agents',
    id: 'agent_1',
    actor,
  };
};

const user: AuthorityGrant = { holder: 'user', user: 'user_1' };

/** Started by `from`, and checked against `actor` wherever one is named. */
const authorityOn = (args: {
  actor: string;
  grant?: AuthorityGrant;
}): WorkAuthority => {
  const { actor, grant = agentGrant(actor) } = args;
  const caps: AuthorityCap[] = [
    { kind: 'grant', grant: agentGrant(actor) },
    { kind: 'grant', grant: user },
    { kind: 'key', key: 'key_1' },
    { kind: 'project_actors', project: project.projectId, actor },
    { kind: 'actor_group', group: 'group_1', actor },
  ];
  return {
    project: project.projectId,
    grant,
    caps,
    principal: { type: 'actor', id: from },
    trigger: null,
    work: null,
    actsFor: { type: 'actor', id: from },
    toolContext: null,
    actor,
    turnActor: null,
    originSession: null,
    callerContext: {},
  };
};

test('a stored authority is checked against the actor that stays', async () => {
  const stored = serializeWorkAuthority(authorityOn({ actor: from }));
  expect(await readWorkAuthority(stored)).toEqual(authorityOn({ actor: into }));
});

test('one held by a user keeps its holder', async () => {
  const authority = authorityOn({ actor: from, grant: user });
  expect(await currentAuthority(authority)).toEqual(
    authorityOn({ actor: into, grant: user })
  );
});

test('one naming no joined actor is as it was', async () => {
  const authority = authorityOn({ actor: other });
  expect(await currentAuthority(authority)).toEqual(authority);
});

test('what does not read as an authority is none', async () => {
  expect(await readWorkAuthority({ grant: 'none' })).toBe(null);
});

describe('a tool context', () => {
  test('serves the actor that stays, without the external id of the other', async () => {
    const bag = { actor_id: from, actor_external_id: 'of-the-other', key: 'v' };
    const current = await currentToolContext(bag);
    expect(current).toMatchObject({ actor_id: into, key: 'v' });
    expect(current.actor_external_id).not.toBe('of-the-other');
  });

  test('of another actor, or of none, is as it was', async () => {
    const bags: Record<string, string>[] = [{ actor_id: other }, { key: 'v' }];
    for (const bag of bags) {
      expect(await currentToolContext(bag)).toEqual(bag);
      expect(await servesCurrentActor(bag)).toBe(true);
    }
    expect(await servesCurrentActor(null)).toBe(true);
  });

  test('of the actor that went serves another', async () => {
    expect(await servesCurrentActor({ actor_id: from })).toBe(false);
  });
});

test('a queued ingest is for the actor that stays', async () => {
  const attemptId = crypto.randomUUID();
  await db.sequelize.transaction((transaction: Transaction) => {
    return enqueueIngestion({
      attempt: { docId: 2_000_000_000, attemptId },
      projectId: 1,
      input: {
        docPath: '/a.pdf',
        endUser: { actorId: from },
        authority: authorityOn({ actor: from }),
      },
      transaction,
    });
  });
  const items = await claimItems({ queue: ingestionQueue, limit: 10 });
  const item = items.find(({ payload }) => {
    return payload.attemptId === attemptId;
  });
  const task = item && (await toIngestionTask(item));
  expect(task?.input?.endUser.actorId).toBe(into);
  expect(task?.input?.authority?.actor).toBe(into);
});

test('a move by a run that is gone keeps the authority its task stores', async () => {
  const stored = serializeWorkAuthority(authorityOn({ actor: from }));
  const authority = await resolveDispatchAuthority({
    args: {
      principal: { kind: 'automation', id: null, actsFor: null },
      orchestrationRunId: 'orch_run_gone',
    },
    task: { authority: stored },
  });
  expect(authority).toEqual(authorityOn({ actor: into }));
});
