import crypto from 'node:crypto';

import { db } from 'src/db';
import { actorTokenAudience } from 'src/lib/actorIssuer';
import { fileException } from 'src/lib/exceptions';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient } from '../../testClient';

const ACTOR_ACTIONS = [
  'exceptions:AcknowledgeException',
  'exceptions:GetException',
  'exceptions:ListExceptions',
  'exceptions:ResolveException',
];

const idsOf = (body: { data: { id: string }[] }): string[] => {
  return body.data.map((each) => {
    return each.id;
  });
};

/**
 * A request serving an actor reaches only the exceptions that actor's
 * generations raised (`rest/v1/servedActor.ts`).
 */
describe('Exceptions a request serving an actor reaches', () => {
  let adminToken: string;
  let actorToken: string;
  let readOnlyActorToken: string;
  let projectId: string;
  let projectDbId: number;
  let actorA: string;
  let actorB: string;
  let mine: string;
  let theirs: string;
  let nobodys: string;

  const asAdmin = () => {
    return authenticatedTestClient(adminToken);
  };
  const asActor = () => {
    return authenticatedTestClient(actorToken);
  };

  const createActor = async (name: string): Promise<string> => {
    const res = await asAdmin()
      .post('/api/v1/actors')
      .send({ project_id: projectId, name });
    expect(res.status).toBe(201);
    return res.body.id;
  };

  const file = async (actorId: string | null): Promise<string> => {
    const filed = await fileException({
      projectId: projectDbId,
      kind: 'guardrail_tripwire',
      title: `Raised by ${actorId ?? 'no actor'}`,
      actorId,
    });
    return filed.id;
  };

  const mintToken = async (action: string[]): Promise<string> => {
    const policy = await asAdmin()
      .post('/api/v1/policies')
      .send({
        project_id: projectId,
        document: { statement: [{ effect: 'Allow', action }] },
      });
    expect(policy.status).toBe(201);
    const minted = await asAdmin()
      .post('/api/v1/actor-tokens')
      .send({
        actor_id: actorA,
        audience: actorTokenAudience(),
        policy_ids: [policy.body.id],
      });
    expect(minted.status).toBe(201);
    return minted.body.access_token;
  };

  const statusOf = async (id: string): Promise<string> => {
    const row = await db.ExceptionItem.findOne({ where: { publicId: id } });
    return row!.status;
  };

  beforeAll(async () => {
    process.env.TOOL_ASSERTION_PRIVATE_KEY = crypto
      .generateKeyPairSync('ed25519')
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    const setup = await setupProjectWithUsers({
      prefix: 'exceptionservedactor',
      policyActions: [],
    });
    adminToken = setup.adminToken;
    projectId = setup.projectId;
    projectDbId = (await db.Project.findOne({
      where: { publicId: projectId },
    }))!.id;
    actorA = await createActor('A');
    actorB = await createActor('B');
    actorToken = await mintToken(ACTOR_ACTIONS);
    readOnlyActorToken = await mintToken(['exceptions:GetException']);
  });

  beforeEach(async () => {
    await db.ExceptionItem.destroy({ where: { projectId: projectDbId } });
    mine = await file(actorA);
    theirs = await file(actorB);
    nobodys = await file(null);
  });

  const outside: [string, () => string][] = [
    [
      "another actor's",
      () => {
        return theirs;
      },
    ],
    [
      "no actor's",
      () => {
        return nobodys;
      },
    ],
  ];

  describe('GET /api/v1/exceptions', () => {
    test("lists only the actor's own", async () => {
      const res = await asActor().get('/api/v1/exceptions');
      expect(res.status).toBe(200);
      expect(idsOf(res.body)).toEqual([mine]);
    });

    test('naming the actor itself answers the same', async () => {
      const res = await asActor().get(`/api/v1/exceptions?actor_id=${actorA}`);
      expect(res.status).toBe(200);
      expect(idsOf(res.body)).toEqual([mine]);
    });

    test('naming another actor is 400 ACTOR_MISMATCH', async () => {
      const res = await asActor().get(`/api/v1/exceptions?actor_id=${actorB}`);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('ACTOR_MISMATCH');
    });

    test('a request serving no actor lists every one, or the actor it names', async () => {
      const url = `/api/v1/exceptions?project_id=${projectId}`;
      const all = await asAdmin().get(url);
      expect(idsOf(all.body).sort()).toEqual([mine, theirs, nobodys].sort());
      const named = await asAdmin().get(`${url}&actor_id=${actorB}`);
      expect(idsOf(named.body)).toEqual([theirs]);
    });
  });

  describe('/api/v1/exceptions/:exception_id', () => {
    test.each(outside)(
      '%s is 404 on every route and stays open',
      async (_label, target) => {
        const url = `/api/v1/exceptions/${target()}`;
        for (const res of [
          await asActor().get(url),
          await asActor().post(`${url}/acknowledge`),
          await asActor().post(`${url}/resolve`).send({ note: 'taken' }),
        ]) {
          expect(res.status).toBe(404);
          expect(res.body.error.code).toBe('EXCEPTION_NOT_FOUND');
        }
        expect(await statusOf(target())).toBe('open');
      }
    );

    test("the actor's own is read, acknowledged and resolved", async () => {
      const url = `/api/v1/exceptions/${mine}`;
      const read = await asActor().get(url);
      expect(read.status).toBe(200);
      expect(read.body.actor_id).toBe(actorA);
      const acknowledged = await asActor().post(`${url}/acknowledge`);
      expect(acknowledged.status).toBe(200);
      const resolved = await asActor()
        .post(`${url}/resolve`)
        .send({ note: 'done' });
      expect(resolved.status).toBe(200);
      expect(await statusOf(mine)).toBe('resolved');
    });

    test('an action the token does not grant stays 403 on its own', async () => {
      const res = await authenticatedTestClient(readOnlyActorToken).post(
        `/api/v1/exceptions/${mine}/acknowledge`
      );
      expect(res.status).toBe(403);
    });

    test.each(outside)(
      'a request serving no actor reaches %s',
      async (_label, target) => {
        const url = `/api/v1/exceptions/${target()}`;
        expect((await asAdmin().get(url)).status).toBe(200);
        expect((await asAdmin().post(`${url}/acknowledge`)).status).toBe(200);
        expect(
          (await asAdmin().post(`${url}/resolve`).send({ note: 'x' })).status
        ).toBe(200);
      }
    );
  });
});
