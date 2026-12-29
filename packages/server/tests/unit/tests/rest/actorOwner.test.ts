import { db } from 'src/db';

import {
  ACTOR_TOKEN_TEST_AUDIENCE,
  withActorTokens,
} from '../../fixtures/actorTokenEnv';
import { joinActors } from '../../fixtures/actorUnions';
import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient } from '../../testClient';

/** An actor's `owner_actor_id`: one level, written by the app's server only. */

let adminToken: string;
let projectId: string;
let otherProjectId: string;

const asAdmin = () => {
  return authenticatedTestClient(adminToken);
};

const createActor = async (
  args: { project?: string } = {}
): Promise<string> => {
  const res = await asAdmin()
    .post('/api/v1/actors')
    .send({ project_id: args.project ?? projectId, name: 'someone' });
  expect(res.status).toBe(201);
  return res.body.id;
};

const setOwner = (args: { actor: string; owner: string | null }) => {
  return asAdmin()
    .patch(`/api/v1/actors/${args.actor}`)
    .send({ owner_actor_id: args.owner });
};

const ownerOf = async (actor: string): Promise<string | null> => {
  const res = await asAdmin().get(`/api/v1/actors/${actor}`);
  expect(res.status).toBe(200);
  return res.body.owner_actor_id;
};

const listedBy = async (owner: string): Promise<string[]> => {
  const res = await asAdmin().get(
    `/api/v1/actors?project_id=${projectId}&owner_actor_id=${owner}`
  );
  expect(res.status).toBe(200);
  return res.body.data
    .map((each: { id: string }) => {
      return each.id;
    })
    .sort();
};

beforeAll(async () => {
  process.env.ACTOR_UNION_WORKER_DISABLED = 'true';
  const setup = await setupProjectWithUsers({
    prefix: 'actorowner',
    policyActions: [],
    createOtherProject: true,
  });
  adminToken = setup.adminToken;
  projectId = setup.projectId;
  otherProjectId = setup.otherProjectId as string;
});

afterAll(() => {
  delete process.env.ACTOR_UNION_WORKER_DISABLED;
});

describe('PATCH /api/v1/actors/{actor_id} with owner_actor_id', () => {
  test('sets the owner, served on the actor, and null clears it', async () => {
    const [owner, owned] = [await createActor(), await createActor()];

    const res = await setOwner({ actor: owned, owner });

    expect(res.status).toBe(200);
    expect(res.body.owner_actor_id).toBe(owner);
    expect(await ownerOf(owned)).toBe(owner);
    expect(await ownerOf(owner)).toBeNull();
    expect((await setOwner({ actor: owned, owner: null })).status).toBe(200);
    expect(await ownerOf(owned)).toBeNull();
  });

  test('an owner of another project is 400 ACTOR_NOT_FOUND', async () => {
    const owner = await createActor({ project: otherProjectId });
    const owned = await createActor();

    const res = await setOwner({ actor: owned, owner });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('ACTOR_NOT_FOUND');
    expect(await ownerOf(owned)).toBeNull();
  });

  test.each([
    ['the owner is owned', 'owner_owned'],
    ['the actor owns others', 'actor_owns'],
    ['the actor itself', 'self'],
  ])('%s is 409 ACTOR_OWNER_NESTED', async (_, reason) => {
    const [top, middle, bottom] = [
      await createActor(),
      await createActor(),
      await createActor(),
    ];
    if (reason !== 'self') {
      const first =
        reason === 'owner_owned'
          ? { actor: middle, owner: top }
          : { actor: bottom, owner: middle };
      expect((await setOwner(first)).status).toBe(200);
    }
    const second =
      reason === 'owner_owned'
        ? { actor: bottom, owner: middle }
        : reason === 'actor_owns'
          ? { actor: middle, owner: top }
          : { actor: middle, owner: middle };

    const res = await setOwner(second);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ACTOR_OWNER_NESTED');
    expect(res.body.error.meta.reason).toBe(reason);
    expect(await ownerOf(second.actor)).toBeNull();
  });

  test('two writes at once that would nest leave one level', async () => {
    const [top, middle, bottom] = [
      await createActor(),
      await createActor(),
      await createActor(),
    ];

    const statuses = (
      await Promise.all([
        setOwner({ actor: middle, owner: top }),
        setOwner({ actor: bottom, owner: middle }),
      ])
    )
      .map((res) => {
        return res.status;
      })
      .sort();

    expect(statuses).toEqual([200, 409]);
    const owners = [await ownerOf(middle), await ownerOf(bottom)];
    expect(
      owners.filter((owner) => {
        return owner !== null;
      })
    ).toHaveLength(1);
  });

  test("an actor's own access token never writes it, whatever its policies", async () => {
    await withActorTokens(async () => {
      const [owner, owned, other] = [
        await createActor(),
        await createActor(),
        await createActor(),
      ];
      const policy = await asAdmin()
        .post('/api/v1/policies')
        .send({
          project_id: projectId,
          document: {
            statement: [{ effect: 'Allow', action: ['actors:*'] }],
          },
        });
      expect(policy.status).toBe(201);
      const minted = await asAdmin()
        .post('/api/v1/actor-tokens')
        .send({
          actor_id: owned,
          audience: ACTOR_TOKEN_TEST_AUDIENCE,
          policy_ids: [policy.body.id],
        });
      expect(minted.status).toBe(201);
      const asActor = authenticatedTestClient(minted.body.access_token);

      const own = await asActor
        .patch(`/api/v1/actors/${owned}`)
        .send({ owner_actor_id: owner });
      const another = await authenticatedTestClient(minted.body.access_token)
        .patch(`/api/v1/actors/${other}`)
        .send({ owner_actor_id: owned });

      expect(own.status).toBe(403);
      expect(own.body.error.code).toBe('ACTOR_OWNER_WRITE_REFUSED');
      expect(another.status).toBe(403);
      expect(another.body.error.code).toBe('ACTOR_OWNER_WRITE_REFUSED');
      expect(await ownerOf(owned)).toBeNull();
      expect(await ownerOf(other)).toBeNull();
    });
  });
});

describe('GET /api/v1/actors?owner_actor_id=', () => {
  test('lists the actors the owner owns', async () => {
    const [owner, first, second] = [
      await createActor(),
      await createActor(),
      await createActor(),
    ];
    await createActor();
    await setOwner({ actor: first, owner });
    await setOwner({ actor: second, owner });

    expect(await listedBy(owner)).toEqual([first, second].sort());
  });

  test("a joined owner's id lists what the actor that stays owns", async () => {
    const [owner, owned, into] = [
      await createActor(),
      await createActor(),
      await createActor(),
    ];
    await setOwner({ actor: owned, owner });

    expect(await joinActors({ from: owner, into, shape: 'accounts' })).toEqual({
      status: 'joined',
    });

    expect(await ownerOf(owned)).toBe(into);
    expect(await listedBy(owner)).toEqual([owned]);
    expect(await listedBy(into)).toEqual([owned]);
  });

  test('an unknown owner lists nothing', async () => {
    expect(await listedBy('actor_unknown')).toEqual([]);
  });
});

describe('DELETE /api/v1/actors/{actor_id} of an owner', () => {
  test('is 409 ACTOR_OWNS_ACTORS until what it owns is deleted', async () => {
    const [owner, owned] = [await createActor(), await createActor()];
    await setOwner({ actor: owned, owner });

    const refused = await asAdmin().delete(`/api/v1/actors/${owner}`);

    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('ACTOR_OWNS_ACTORS');
    expect(refused.body.error.meta.owned).toBe(1);
    expect(await ownerOf(owned)).toBe(owner);
    expect((await asAdmin().delete(`/api/v1/actors/${owned}`)).status).toBe(
      200
    );
    expect((await asAdmin().delete(`/api/v1/actors/${owner}`)).status).toBe(
      200
    );
  });

  test('a forced project delete removes owners and owned alike', async () => {
    const project = await asAdmin()
      .post('/api/v1/projects')
      .send({ name: 'actor owner force delete' });
    expect(project.status).toBe(201);
    const [owner, owned] = [
      await createActor({ project: project.body.id }),
      await createActor({ project: project.body.id }),
    ];
    expect((await setOwner({ actor: owned, owner })).status).toBe(200);

    const res = await asAdmin().delete(
      `/api/v1/projects/${project.body.id}?force=true`
    );

    expect(res.status).toBe(204);
    expect(await db.Actor.count({ where: { publicId: [owner, owned] } })).toBe(
      0
    );
  });
});
