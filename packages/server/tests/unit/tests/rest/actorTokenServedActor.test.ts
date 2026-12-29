import { db } from 'src/db';

import {
  ACTOR_TOKEN_TEST_AUDIENCE,
  withActorTokens,
} from '../../fixtures/actorTokenEnv';
import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient } from '../../testClient';

const ACTOR_ACTIONS = [
  'actors:CreateActorToken',
  'actors:DeleteActorToken',
  'actors:ListActorTokens',
  'actors:RefreshActorToken',
];

type Minted = { id: string; access_token: string; refresh_token: string };

/**
 * A request serving an actor reaches only that actor's tokens
 * (`rest/v1/servedActor.ts`), whatever its policies allow in the project.
 */
describe('Actor tokens a request serving an actor reaches', () => {
  let adminToken: string;
  let projectId: string;
  let policyId: string;
  let actorA: string;
  let actorB: string;
  let mine: Minted;
  let theirs: Minted;

  const asAdmin = () => {
    return authenticatedTestClient(adminToken);
  };
  const asActor = () => {
    return authenticatedTestClient(mine.access_token);
  };

  const createActor = async (name: string): Promise<string> => {
    const res = await asAdmin()
      .post('/api/v1/actors')
      .send({ project_id: projectId, name });
    expect(res.status).toBe(201);
    return res.body.id;
  };

  const createPolicy = async (action: string[]): Promise<string> => {
    const res = await asAdmin()
      .post('/api/v1/policies')
      .send({
        project_id: projectId,
        document: { statement: [{ effect: 'Allow', action }] },
      });
    expect(res.status).toBe(201);
    return res.body.id;
  };

  const mint = (args: {
    client: ReturnType<typeof authenticatedTestClient>;
    actorId: string;
    policyIds?: string[];
  }) => {
    return args.client.post('/api/v1/actor-tokens').send({
      actor_id: args.actorId,
      audience: ACTOR_TOKEN_TEST_AUDIENCE,
      policy_ids: args.policyIds ?? [policyId],
    });
  };

  const adminMint = async (actorId: string): Promise<Minted> => {
    const res = await mint({ client: asAdmin(), actorId });
    expect(res.status).toBe(201);
    return res.body;
  };

  const tokensOf = async (actorId: string): Promise<string[]> => {
    const res = await asAdmin().get(`/api/v1/actor-tokens?actor_id=${actorId}`);
    expect(res.status).toBe(200);
    return res.body.data.map((each: { id: string }) => {
      return each.id;
    });
  };

  const spentRefreshTokens = async (id: string): Promise<number> => {
    const row = await db.ActorToken.findOne({ where: { publicId: id } });
    const refreshTokens = await db.ActorTokenRefreshToken.findAll({
      where: { actorTokenId: row!.id },
    });
    return refreshTokens.filter((each) => {
      return each.spentAt !== null;
    }).length;
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'actortokenservedactor',
      policyActions: [],
    });
    adminToken = setup.adminToken;
    projectId = setup.projectId;
    policyId = await createPolicy(ACTOR_ACTIONS);
  });

  /** Each test under a fresh actor A and B, a token each. */
  const inDeployment = (run: () => Promise<void>) => {
    return () => {
      return withActorTokens(async () => {
        actorA = await createActor('A');
        actorB = await createActor('B');
        mine = await adminMint(actorA);
        theirs = await adminMint(actorB);
        await run();
      });
    };
  };

  describe('GET /api/v1/actor-tokens', () => {
    test.each(['', '?actor_id='])(
      "without an actor lists only the actor's own (%p)",
      async (query) => {
        await inDeployment(async () => {
          const res = await asActor().get(`/api/v1/actor-tokens${query}`);
          expect(res.status).toBe(200);
          expect(
            res.body.data.map((each: { id: string; actor_id: string }) => {
              return [each.id, each.actor_id];
            })
          ).toEqual([[mine.id, actorA]]);
        })();
      }
    );

    test(
      "naming the actor lists the actor's own",
      inDeployment(async () => {
        const res = await asActor().get(
          `/api/v1/actor-tokens?actor_id=${actorA}`
        );
        expect(res.status).toBe(200);
        expect(res.body.data).toHaveLength(1);
      })
    );

    test(
      'naming another actor is 400 ACTOR_MISMATCH',
      inDeployment(async () => {
        const res = await asActor().get(
          `/api/v1/actor-tokens?actor_id=${actorB}`
        );
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('ACTOR_MISMATCH');
      })
    );

    test(
      'a request serving no actor lists every one',
      inDeployment(async () => {
        const res = await asAdmin().get('/api/v1/actor-tokens?limit=100');
        expect(
          res.body.data.map((each: { id: string }) => {
            return each.id;
          })
        ).toEqual(expect.arrayContaining([mine.id, theirs.id]));
      })
    );
  });

  describe('POST /api/v1/actor-tokens', () => {
    test(
      'naming another actor is 400 ACTOR_MISMATCH and mints nothing',
      inDeployment(async () => {
        const res = await mint({ client: asActor(), actorId: actorB });
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('ACTOR_MISMATCH');
        expect(await tokensOf(actorB)).toEqual([theirs.id]);
      })
    );

    test(
      'an actor that does not exist answers as another one does',
      inDeployment(async () => {
        const res = await mint({
          client: asActor(),
          actorId: 'actor_doesnotexist',
        });
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('ACTOR_MISMATCH');
      })
    );

    test(
      'naming the actor mints under policies its token holds, no wider',
      inDeployment(async () => {
        const held = await mint({ client: asActor(), actorId: actorA });
        expect(held.status).toBe(201);
        expect(held.body.actor_id).toBe(actorA);

        const wider = await mint({
          client: asActor(),
          actorId: actorA,
          policyIds: [await createPolicy(['agents:ListSessions'])],
        });
        expect(wider.status).toBe(403);
        expect(wider.body.error.code).toBe('POLICY_GRANT_NOT_HELD');
      })
    );
  });

  describe('POST /api/v1/actor-tokens/refresh', () => {
    test(
      "another actor's refresh token is 401 ACTOR_TOKEN_INVALID and stays unspent",
      inDeployment(async () => {
        const res = await asActor()
          .post('/api/v1/actor-tokens/refresh')
          .send({ refresh_token: theirs.refresh_token });
        expect(res.status).toBe(401);
        expect(res.body.error.code).toBe('ACTOR_TOKEN_INVALID');
        expect(await spentRefreshTokens(theirs.id)).toBe(0);
      })
    );

    test(
      "the actor's own is refreshed",
      inDeployment(async () => {
        const res = await asActor()
          .post('/api/v1/actor-tokens/refresh')
          .send({ refresh_token: mine.refresh_token });
        expect(res.status).toBe(200);
        expect(res.body.actor_id).toBe(actorA);
      })
    );
  });

  describe('DELETE /api/v1/actor-tokens/:actor_token_id', () => {
    test(
      "another actor's is 404 and stays",
      inDeployment(async () => {
        const res = await asActor().delete(`/api/v1/actor-tokens/${theirs.id}`);
        expect(res.status).toBe(404);
        expect(await tokensOf(actorB)).toEqual([theirs.id]);
      })
    );

    test(
      "another actor's is 404 where the token's policies refuse it",
      inDeployment(async () => {
        const narrow = await mint({
          client: asAdmin(),
          actorId: actorA,
          policyIds: [await createPolicy(['actors:ListActorTokens'])],
        });
        const client = authenticatedTestClient(narrow.body.access_token);

        const outside = await client.delete(
          `/api/v1/actor-tokens/${theirs.id}`
        );
        const own = await client.delete(`/api/v1/actor-tokens/${mine.id}`);

        expect(outside.status).toBe(404);
        expect(own.status).toBe(403);
      })
    );

    test(
      "the actor's own is revoked",
      inDeployment(async () => {
        const res = await asActor().delete(`/api/v1/actor-tokens/${mine.id}`);
        expect(res.status).toBe(204);
        expect(await tokensOf(actorA)).toEqual([]);
      })
    );
  });
});
