import crypto from 'node:crypto';

import { db } from 'src/db';
import { actorTokenAudience } from 'src/lib/actorIssuer';

import { withActorTokens } from '../../fixtures/actorTokenEnv';
import { joinActors } from '../../fixtures/actorUnions';
import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient } from '../../testClient';

/**
 * `POST /actors` from a request serving an actor creates a new actor or finds
 * the served one, and answers nothing of any other.
 */
describe('POST /api/v1/actors from a request serving an actor', () => {
  let adminToken: string;
  let projectId: string;
  let policyId: string;

  const createAs = (token: string, body: object) => {
    return authenticatedTestClient(token)
      .post('/api/v1/actors')
      .send({ project_id: projectId, name: 'person', ...body });
  };

  const uniqueId = (): string => {
    return `x:${crypto.randomUUID()}`;
  };

  const createActor = async (body: object = {}): Promise<string> => {
    const res = await createAs(adminToken, body);
    expect(res.status).toBe(201);
    return res.body.id;
  };

  const servedToken = async (actorId: string): Promise<string> => {
    const res = await authenticatedTestClient(adminToken)
      .post('/api/v1/actor-tokens')
      .send({
        actor_id: actorId,
        audience: actorTokenAudience(),
        policy_ids: [policyId],
      });
    expect(res.status).toBe(201);
    return res.body.access_token;
  };

  const recordOf = async (actorId: string) => {
    const res = await authenticatedTestClient(adminToken).get(
      `/api/v1/actors/${actorId}`
    );
    expect(res.status).toBe(200);
    return res.body;
  };

  const inDeployment = (run: () => Promise<void>) => {
    return () => {
      return withActorTokens(run);
    };
  };

  const expectRefused = (
    res: { status: number; body: { error: { code: string; meta: object } } },
    args: { externalId: string; held: string }
  ) => {
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('IDENTITY_ALREADY_LINKED');
    expect(res.body.error.meta).toEqual({ identity: args.externalId });
    expect(JSON.stringify(res.body)).not.toContain(args.held);
    expect(JSON.stringify(res.body)).not.toContain('held-secret');
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'actorcreateserved',
      policyActions: [],
    });
    adminToken = setup.adminToken;
    projectId = setup.projectId;
    const policy = await authenticatedTestClient(adminToken)
      .post('/api/v1/policies')
      .send({
        project_id: projectId,
        document: {
          statement: [{ effect: 'Allow', action: ['actors:CreateActor'] }],
        },
      });
    expect(policy.status).toBe(201);
    policyId = policy.body.id;
  });

  test(
    "another actor's external_id is 409, saying and writing nothing of it",
    inDeployment(async () => {
      const externalId = uniqueId();
      const held = await createActor({
        external_id: externalId,
        name: 'held-secret-name',
        instructions: 'held-secret-instructions',
      });
      const before = await recordOf(held);

      const res = await createAs(await servedToken(await createActor()), {
        external_id: externalId,
        name: 'taken',
        instructions: 'taken',
      });

      expectRefused(res, { externalId, held });
      expect(await recordOf(held)).toEqual(before);
    })
  );

  test(
    'an identity another actor holds beside its external_id is 409',
    inDeployment(async () => {
      const externalId = uniqueId();
      const held = await createActor({ external_id: uniqueId() });
      const linked = await authenticatedTestClient(adminToken)
        .post(`/api/v1/actors/${held}/identities`)
        .send({ identity: externalId });
      expect(linked.status).toBe(201);

      const res = await createAs(await servedToken(await createActor()), {
        external_id: externalId,
      });

      expectRefused(res, { externalId, held });
    })
  );

  test(
    'an actor created between the check and the insert is 409, leaving no row',
    inDeployment(async () => {
      const externalId = uniqueId();
      const token = await servedToken(await createActor());
      const held = await createActor({ external_id: externalId });
      const count = await db.Actor.count();
      const lookup = jest
        .spyOn(db.ActorIdentity, 'findOne')
        .mockResolvedValueOnce(null);
      try {
        const res = await createAs(token, { external_id: externalId });
        expectRefused(res, { externalId, held });
        expect(lookup.mock.calls.length).toBeGreaterThan(1);
      } finally {
        lookup.mockRestore();
      }
      expect(await db.Actor.count()).toBe(count);
    })
  );

  test(
    'racing a project credential, it creates the actor or is 409',
    inDeployment(async () => {
      const token = await servedToken(await createActor());
      for (let round = 0; round < 5; round += 1) {
        const externalId = uniqueId();
        const [served, project] = await Promise.all([
          createAs(token, { external_id: externalId }),
          createAs(adminToken, { external_id: externalId }),
        ]);
        expect([served.status, project.status]).toEqual(
          served.status === 201 ? [201, 200] : [409, 201]
        );
      }
    })
  );

  test(
    'a new external_id creates its actor',
    inDeployment(async () => {
      const token = await servedToken(await createActor());
      const res = await createAs(token, { external_id: uniqueId() });
      expect(res.status).toBe(201);
    })
  );

  test(
    "the served actor's own external_id finds it",
    inDeployment(async () => {
      const externalId = uniqueId();
      const own = await createActor({ external_id: externalId });
      const res = await createAs(await servedToken(own), {
        external_id: externalId,
      });
      expect(res.status).toBe(200);
      expect(res.body.id).toBe(own);
    })
  );

  test(
    'the external_id of an actor joined into the served one finds it',
    inDeployment(async () => {
      const externalId = uniqueId();
      const own = await createActor();
      const joined = await createActor({ external_id: externalId });
      await joinActors({ from: joined, into: own, shape: 'accounts' });
      const res = await createAs(await servedToken(own), {
        external_id: externalId,
      });
      expect(res.status).toBe(200);
      expect(res.body.id).toBe(own);
    })
  );

  test('a request serving no actor finds any of them', async () => {
    const externalId = uniqueId();
    const held = await createActor({ external_id: externalId });
    const res = await createAs(adminToken, { external_id: externalId });
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(held);
  });
});
