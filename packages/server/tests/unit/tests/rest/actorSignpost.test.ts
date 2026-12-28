import { uniteActors } from 'src/lib/actorUnion';

import {
  settleUnions,
  startUnionProject,
  type UnionProject,
} from '../../fixtures/actorUnions';
import { createScopedPrincipal } from '../../fixtures/bootstrap';
import { authenticatedTestClient, loginAs } from '../../testClient';

/**
 * The id of an actor joined into another, in a request: it names the actor
 * that stays before any permission is checked. Its own credentials are refused.
 */

let project: UnionProject;
let from: string;
let into: string;
let stranger: string;
let mine: { memory: string; session: string; case: string };
let policyId: string;
let old: Awaited<ReturnType<UnionProject['token']>>;
let own: Awaited<ReturnType<UnionProject['token']>>;

const ACTIONS = [
  'actors:GetActor',
  'memories:ListMemories',
  'memories:CreateMemory',
  'agents:ListSessions',
  'agents:CreateSession',
];

const asToken = (token: Record<string, unknown>) => {
  return authenticatedTestClient(String(token.access_token));
};

beforeAll(async () => {
  process.env.ACTOR_UNION_WORKER_DISABLED = 'true';
  project = await startUnionProject({ prefix: 'signpost' });
  from = await project.actor();
  into = await project.actor();
  stranger = await project.actor();
  mine = {
    memory: await project.memory(from),
    session: await project.session(from),
    case: await project.openCase({
      playbookId: project.playbooks.perActor,
      actorId: from,
      subject: null,
    }),
  };
  await project.memory(stranger);
  policyId = await project.createPolicy({
    statement: [{ effect: 'Allow', action: ACTIONS }],
  });
  old = await project.token(from, [policyId]);
  own = await project.token(into, [policyId]);
  expect((await asToken(old).get(`/api/v1/actors/${from}`)).status).toBe(200);
  await uniteActors({ from, into, shape: 'accounts' });
  await settleUnions();
});

afterAll(async () => {
  delete process.env.ACTOR_UNION_WORKER_DISABLED;
  await project.close();
});

const idsOf = (res: { status: number; body: { data: { id: string }[] } }) => {
  expect({ status: res.status, body: res.body }).toMatchObject({ status: 200 });
  return res.body.data.map(({ id }) => {
    return id;
  });
};

describe('the id that went names the actor that stays', () => {
  test('in a path', async () => {
    const res = await project.api().get(`/api/v1/actors/${from}`);
    expect(res.body.id).toBe(into);
    const patched = await project
      .api()
      .patch(`/api/v1/actors/${from}`)
      .send({ name: 'renamed' });
    expect(patched.body).toMatchObject({ id: into, name: 'renamed' });
  });

  test('in a query', async () => {
    const at = async (path: string) => {
      return idsOf(await project.api().get(path));
    };
    const { projectId } = project;
    expect(
      await at(
        `/api/v1/memories?memory_store_id=${project.storeId}&actor_id=${from}`
      )
    ).toEqual([mine.memory]);
    expect(
      await at(`/api/v1/sessions?project_id=${projectId}&actor_id=${from}`)
    ).toEqual([mine.session]);
    for (const field of ['actor_id', 'subject']) {
      expect(
        await at(
          `/api/v1/playbook-cases?project_id=${projectId}&${field}=${from}`
        )
      ).toEqual([mine.case]);
    }
  });

  test('in a body', async () => {
    const agentId = await project.createAgent({});
    const session = await project.created('/api/v1/sessions', {
      agent_id: agentId,
      actor_id: from,
    });
    expect(session.actor_id).toBe(into);
    const quota = await project.created('/api/v1/quotas', {
      project_id: project.projectId,
      scope: 'actor',
      scope_ref: from,
      metric: 'tokens',
      window: 'calendar_month',
      limit: 5,
    });
    expect(quota.scope_ref).toBe(into);
  });

  test('as no actor is listed', async () => {
    const ids = idsOf(
      await project
        .api()
        .get(`/api/v1/actors?project_id=${project.projectId}&limit=100`)
    );
    expect(ids).toContain(into);
    expect(ids).not.toContain(from);
  });
});

describe('permission is checked on the actor that stays', () => {
  test('a policy on it alone reaches it by both ids, and no other', async () => {
    const username = 'signpostreader';
    await createScopedPrincipal({
      adminToken: project.adminToken,
      projectId: project.projectId,
      username,
      actions: ['projects:GetProject'],
    });
    const users = await project.api().get('/api/v1/users?limit=100');
    const user = users.body.data.find((row: { username: string }) => {
      return row.username === username;
    });
    const only = await project.createPolicy({
      statement: [
        {
          effect: 'Allow',
          action: ['actors:GetActor'],
          resource: [`srn:project/${project.projectId}/actor/${into}`],
        },
      ],
    });
    await project
      .api()
      .put(`/api/v1/users/${user.id}/policies`)
      .send({ policy_ids: [only] });
    const reader = authenticatedTestClient(
      await loginAs(username, `${username}pass`)
    );

    for (const id of [into, from]) {
      const res = await reader.get(`/api/v1/actors/${id}`);
      expect({ status: res.status, body: res.body }).toMatchObject({
        status: 200,
        body: { id: into },
      });
    }
    expect([403, 404]).toContain(
      (await reader.get(`/api/v1/actors/${stranger}`)).status
    );
  });

  test('its own token acts under the old id, and another’s does not', async () => {
    const path = `/api/v1/memories?memory_store_id=${project.storeId}&actor_id=${from}`;
    expect(idsOf(await asToken(own).get(path))).toEqual([mine.memory]);

    const other = await project.token(stranger, [policyId]);
    const res = await asToken(other).get(path);
    expect(res.body.error.code).toBe('ACTOR_MISMATCH');
  });
});

describe('the credentials of the actor that went', () => {
  test('its access token is refused', async () => {
    const res = await asToken(old).get(`/api/v1/actors/${into}`);
    expect(res.status).toBe(401);
  });

  test('its refresh token is refused', async () => {
    const res = await project
      .api()
      .post('/api/v1/actor-tokens/refresh')
      .send({ refresh_token: old.refresh_token });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
  });

  test('a token asked for under its id is the staying actor’s', async () => {
    const minted = await project.token(from, [policyId]);
    expect(minted.actor_id).toBe(into);
    const res = await asToken(minted).get(`/api/v1/actors/${into}`);
    expect(res.status).toBe(200);
  });
});
