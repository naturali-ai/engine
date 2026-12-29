import crypto from 'node:crypto';

import { db } from 'src/db';
import { actorTokenAudience } from 'src/lib/actorIssuer';

import { joinActors } from '../../fixtures/actorUnions';
import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { seedUsageEvent } from '../../fixtures/quotaSeed';
import { authenticatedTestClient } from '../../testClient';

const QUOTA_ACTIONS = [
  'quotas:CreateQuota',
  'quotas:GetQuota',
  'quotas:ListQuotas',
  'quotas:UpdateQuota',
];

/**
 * A quota is configuration and its `current_usage` what people spent: a
 * request serving an actor reads that of the actor's own quota only.
 */
describe('Quota usage a request serving an actor reads', () => {
  let adminToken: string;
  let actorToken: string;
  let projectId: string;
  let actorA: string;
  let own: string;
  let others: Record<string, string>;

  const asAdmin = () => {
    return authenticatedTestClient(adminToken);
  };
  const asActor = () => {
    return authenticatedTestClient(actorToken);
  };

  const create = async (path: string, body: object): Promise<string> => {
    const res = await asAdmin()
      .post(`/api/v1/${path}`)
      .send({ project_id: projectId, ...body });
    expect(res.status).toBe(201);
    return res.body.id;
  };

  const quota = (body: object) => {
    return create('quotas', {
      metric: 'tokens',
      window: 'calendar_month',
      limit: 1000,
      mode: 'monitor',
      ...body,
    });
  };

  beforeAll(async () => {
    process.env.TOOL_ASSERTION_PRIVATE_KEY = crypto
      .generateKeyPairSync('ed25519')
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    const setup = await setupProjectWithUsers({
      prefix: 'quotaservedactor',
      policyActions: [],
    });
    adminToken = setup.adminToken;
    projectId = setup.projectId;
    const project = await db.Project.findOne({
      where: { publicId: projectId },
    });
    actorA = await create('actors', { name: 'A' });
    const actorB = await create('actors', { name: 'B' });
    for (const actor of [actorA, actorB]) {
      const row = await db.Actor.findOne({ where: { publicId: actor } });
      await seedUsageEvent({
        projectInternalId: project!.id,
        actorInternalId: row!.id,
        tokens: { input: 10 },
      });
    }
    own = await quota({ scope: 'actor', scope_ref: actorA });
    others = {
      project: await quota({ scope: 'project' }),
      'another actor’s': await quota({ scope: 'actor', scope_ref: actorB }),
      'record count': await quota({
        scope: 'project',
        metric: 'triggers',
        window: 'current',
        mode: 'enforce',
      }),
    };

    const policyId = await create('policies', {
      document: { statement: [{ effect: 'Allow', action: QUOTA_ACTIONS }] },
    });
    const minted = await asAdmin()
      .post('/api/v1/actor-tokens')
      .send({
        actor_id: actorA,
        audience: actorTokenAudience(),
        policy_ids: [policyId],
      });
    expect(minted.status).toBe(201);
    actorToken = minted.body.access_token;
  });

  const eachAnswer = (id: string) => {
    return [
      () => {
        return asActor().get(`/api/v1/quotas/${id}`);
      },
      () => {
        return asActor().patch(`/api/v1/quotas/${id}`).send({ limit: 900 });
      },
    ];
  };

  test.each(['project', 'another actor’s', 'record count'])(
    'a %s quota reads with no current_usage',
    async (name) => {
      for (const answer of eachAnswer(others[name])) {
        const res = await answer();
        expect(res.status).toBe(200);
        expect(res.body.id).toBe(others[name]);
        expect(res.body.limit).toBeGreaterThan(0);
        expect(res.body.current_usage).toBeNull();
      }
    }
  );

  test('a quota it creates answers no usage of the project', async () => {
    const res = await asActor().post('/api/v1/quotas').send({
      project_id: projectId,
      scope: 'project',
      metric: 'tokens',
      window: 'rolling_24h',
      limit: 5,
      mode: 'monitor',
    });
    expect(res.status).toBe(201);
    expect(res.body.current_usage).toBeNull();
  });

  test("the actor's own quota reads its usage", async () => {
    for (const answer of eachAnswer(own)) {
      const res = await answer();
      expect(res.status).toBe(200);
      expect(res.body.current_usage.count).toBe(10);
    }
  });

  test('so does one of an actor joined into it', async () => {
    const joined = await create('actors', { name: 'joined' });
    const id = await quota({
      scope: 'actor',
      scope_ref: joined,
      window: 'rolling_24h',
    });
    await joinActors({ from: joined, into: actorA, shape: 'accounts' });
    const res = await asActor().get(`/api/v1/quotas/${id}`);
    expect(res.body.current_usage).not.toBeNull();
  });

  test('the listing keeps every definition', async () => {
    const res = await asActor().get('/api/v1/quotas?limit=100');
    const ids = res.body.data.map((row: { id: string }) => {
      return row.id;
    });
    expect(ids).toEqual(
      expect.arrayContaining([own, ...Object.values(others)])
    );
  });

  test('a request serving no actor reads every usage', async () => {
    for (const id of [own, others.project, others['another actor’s']]) {
      const res = await asAdmin().get(`/api/v1/quotas/${id}`);
      expect(res.body.current_usage.count).toBeGreaterThan(0);
    }
  });
});
