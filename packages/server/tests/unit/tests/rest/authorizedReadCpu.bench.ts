import http from 'node:http';

import { app } from 'src/app';
import request from 'supertest';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { pollFor } from '../../fixtures/poll';
import { authenticatedTestClient } from '../../testClient';

/** Median, p25 and p75 process CPU of 30 bursts after 5 to warm up. */
const cpuOfBursts = async (burst: () => Promise<void>) => {
  for (let i = 0; i < 5; i += 1) await burst();
  const samples: number[] = [];
  for (let i = 0; i < 30; i += 1) {
    const before = process.cpuUsage();
    await burst();
    const used = process.cpuUsage(before);
    samples.push((used.user + used.system) / 1000);
  }
  samples.sort((a, b) => {
    return a - b;
  });
  return (
    `CPU ms per 45 reads: median ${samples[15].toFixed(1)}, ` +
    `p25 ${samples[7].toFixed(1)}, p75 ${samples[22].toFixed(1)}`
  );
};

/** An IAM token minted by a project key, as an end user reads with it. */
const mintReadToken = async (args: {
  userToken: string;
  projectId: string;
}): Promise<string> => {
  const key = await authenticatedTestClient(args.userToken)
    .post('/api/v1/api-keys')
    .send({ name: 'bench key', project_id: args.projectId });
  expect(key.status).toBe(201);
  const minted = await authenticatedTestClient(key.body.key)
    .post('/api/v1/iam/tokens')
    .send({ principal: { type: 'end_user', id: 'usr_reader' } });
  expect(minted.status).toBe(201);
  return minted.body.token as string;
};

/**
 * Process CPU of 45 concurrent `GET /api/v1/documents/{document_id}` on an IAM
 * token of a project key, for a non-admin user in an organization with two
 * control policies: the median of 30 bursts after 5 warm-up bursts. Not part
 * of the suite (CPU time varies by host); compare two trees on one host:
 *
 *   pnpm --filter @naturali/engine-server test --coverage=false \
 *     --testMatch='**' --testPathPatterns=authorizedReadCpu.bench.ts
 */
describe('CPU of an authorized document read', () => {
  let adminToken: string;
  let userToken: string;
  let userId: string;
  let projectId: string;
  let organizationId: string;
  let documentId: string;

  const admin = () => {
    return authenticatedTestClient(adminToken);
  };

  const controlPolicy = async (statement: unknown[]) => {
    const res = await admin()
      .post('/api/v1/policies')
      .send({ document: { statement } });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'authreadqueries',
      policyActions: ['documents:*', 'api-keys:*', 'iam:*'],
      createNoPermUser: false,
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;
    userId = setup.userId;
    projectId = setup.projectId;

    const organization = await admin()
      .post('/api/v1/organizations')
      .send({ name: 'Read queries', owner_id: userId });
    expect(organization.status).toBe(201);
    organizationId = organization.body.id;
    const added = await admin().put(
      `/api/v1/organizations/${organizationId}/projects/${projectId}`
    );
    expect(added.status).toBe(204);
    const allowAll = await controlPolicy([
      { effect: 'Allow', action: ['*'], resource: ['*'] },
    ]);
    const denyDelete = await controlPolicy([
      { effect: 'Deny', action: ['documents:DeleteDocument'], resource: ['*'] },
    ]);
    const attached = await admin()
      .patch(`/api/v1/organizations/${organizationId}`)
      .send({ control_policy_ids: [allowAll, denyDelete] });
    expect(attached.status).toBe(200);

    const doc = await authenticatedTestClient(userToken)
      .post('/api/v1/documents')
      .send({ project_id: projectId, content: 'Read me.', filename: 'r.txt' });
    expect(doc.status).toBe(201);
    documentId = doc.body.id;
    // Ingestion settles first, so its queued work adds no CPU to a burst.
    await pollFor({
      read: () => {
        return authenticatedTestClient(userToken).get(
          `/api/v1/documents/${documentId}`
        );
      },
      pick: (res) => {
        return res.body.status === 'ready' ? true : undefined;
      },
    });
  });

  test('45 concurrent reads', async () => {
    const token = await mintReadToken({ userToken, projectId });
    const server = http.createServer(app.callback()).listen(0);
    const burst = async () => {
      const responses = await Promise.all(
        Array.from({ length: 45 }, () => {
          return request(server)
            .get(`/api/v1/documents/${documentId}`)
            .set('Authorization', `Bearer ${token}`);
        })
      );
      for (const res of responses) expect(res.status).toBe(200);
    };
    // eslint-disable-next-line no-console
    console.log(await cpuOfBursts(burst));
    server.close();
  }, 300_000);
});
