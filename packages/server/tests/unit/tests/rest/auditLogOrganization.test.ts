import { randomUUID } from 'node:crypto';

import type { AuditEntry } from '@ttoss/audit';
import { makeAuditEntry } from '@ttoss/audit/testing';
import { db } from 'src/db';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient, testClient } from '../../testClient';

let adminToken: string;
let ownerToken: string;
let ownerId: string;
let noPermToken: string;
let projectId: string;
let organizationId: string;
let projectKey: string;
let narrowedKey: string;

const toWire = (entry: AuditEntry, sourceName: string) => {
  return {
    id: entry.id,
    occurred_at: entry.occurredAt.toISOString(),
    action: entry.action,
    outcome: entry.outcome,
    actor: entry.actor,
    resource: entry.resource,
    detail: entry.metadata,
    source: { type: 'service', name: sourceName },
  };
};

const postEntries = (args: {
  token: string;
  body: Record<string, unknown>;
}) => {
  return authenticatedTestClient(args.token)
    .post('/api/v1/audit-log')
    .send(args.body);
};

const storedCount = (ids: string[]) => {
  return db.AuditEntry.count({ where: { publicId: ids } });
};

beforeAll(async () => {
  const setup = await setupProjectWithUsers({
    prefix: 'auditorg',
    policyActions: ['audit:*', 'policies:*'],
    createNoPermUser: true,
  });
  adminToken = setup.adminToken;
  ownerToken = setup.userToken;
  ownerId = setup.userId;
  noPermToken = setup.noPermToken!;
  projectId = setup.projectId;
  const admin = authenticatedTestClient(adminToken);
  const group = await admin
    .post('/api/v1/organizations')
    .send({ name: 'Audited', owner_id: ownerId });
  organizationId = group.body.id;
  const key = await admin
    .post('/api/v1/api-keys')
    .send({ name: 'project key', project_id: projectId });
  projectKey = key.body.key;
  const narrow = await authenticatedTestClient(ownerToken)
    .post('/api/v1/policies')
    .send({
      organization_id: organizationId,
      document: {
        statement: [
          {
            effect: 'Allow',
            action: ['organizations:GetOrganization'],
            resource: [`srn:organization/${organizationId}`],
          },
        ],
      },
    });
  const narrowed = await authenticatedTestClient(ownerToken)
    .post('/api/v1/api-keys')
    .send({
      name: 'narrowed organization key',
      organization_id: organizationId,
      policy_ids: [narrow.body.id],
    });
  narrowedKey = narrowed.body.key;
});

describe('POST /api/v1/audit-log with organization_id', () => {
  test('stores the batch under the organization, read back from its list', async () => {
    const sourceName = `audit-org-${randomUUID()}`;
    const first = makeAuditEntry({ actor: { type: 'user', id: 'usr_a' } });
    const second = makeAuditEntry();

    const res = await postEntries({
      token: ownerToken,
      body: {
        organization_id: organizationId,
        entries: [toWire(first, sourceName), toWire(second, sourceName)],
      },
    });

    expect(res.status).toBe(201);
    expect(
      res.body.data.map((entry: { id: string }) => {
        return entry.id;
      })
    ).toEqual([first.id, second.id]);
    expect(res.body.data[0]).toMatchObject({
      organization_id: organizationId,
      project_id: null,
      srn: `srn:organization/${organizationId}/audit/${first.id}`,
      principal_id: ownerId,
      acts_for: { type: 'user', id: 'usr_a' },
      source: { type: 'service', name: sourceName },
    });
    const list = await authenticatedTestClient(ownerToken)
      .get('/api/v1/audit-log')
      .query({ organization_id: organizationId, source_name: sourceName });
    expect(list.status).toBe(200);
    expect(
      list.body.data.map((entry: { id: string }) => {
        return entry.id;
      })
    ).toEqual(expect.arrayContaining([first.id, second.id]));
    expect(list.body.data).toHaveLength(2);
  });

  test('the organization list holds none of its projects entries', async () => {
    const sourceName = `audit-org-${randomUUID()}`;
    const entry = makeAuditEntry();
    const write = await postEntries({
      token: ownerToken,
      body: { project_id: projectId, entries: [toWire(entry, sourceName)] },
    });
    expect(write.status).toBe(201);

    const list = await authenticatedTestClient(ownerToken)
      .get('/api/v1/audit-log')
      .query({ organization_id: organizationId, source_name: sourceName });

    expect(list.status).toBe(200);
    expect(list.body.data).toEqual([]);
  });

  test('an entry without source is 400 and the batch stores none', async () => {
    const valid = makeAuditEntry();
    const { source: _source, ...unsourced } = toWire(
      makeAuditEntry(),
      'audit-org'
    );

    const res = await postEntries({
      token: ownerToken,
      body: {
        organization_id: organizationId,
        entries: [toWire(valid, 'audit-org'), unsourced],
      },
    });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    expect(await storedCount([valid.id])).toBe(0);
  });

  test('organization_id with project_id is 400', async () => {
    const entry = makeAuditEntry();

    const res = await postEntries({
      token: ownerToken,
      body: {
        organization_id: organizationId,
        project_id: projectId,
        entries: [toWire(entry, 'audit-org')],
      },
    });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    expect(await storedCount([entry.id])).toBe(0);
  });

  test('401 without a credential', async () => {
    const res = await testClient.post('/api/v1/audit-log').send({
      organization_id: organizationId,
      entries: [toWire(makeAuditEntry(), 'audit-org')],
    });

    expect(res.status).toBe(401);
  });

  test('403 for an organization key without organizations:WriteAuditEntries, and nothing is stored', async () => {
    const entry = makeAuditEntry();

    const res = await postEntries({
      token: narrowedKey,
      body: {
        organization_id: organizationId,
        entries: [toWire(entry, 'audit-org')],
      },
    });

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
    expect(await storedCount([entry.id])).toBe(0);
  });

  test('a project key is refused on the organization, and nothing is stored', async () => {
    const entry = makeAuditEntry();

    const res = await postEntries({
      token: projectKey,
      body: {
        organization_id: organizationId,
        entries: [toWire(entry, 'audit-org')],
      },
    });

    expect(res.status).toBe(404);
    expect(await storedCount([entry.id])).toBe(0);
  });

  test('a caller the organization is beyond is refused, and nothing is stored', async () => {
    const entry = makeAuditEntry();

    const res = await postEntries({
      token: noPermToken,
      body: {
        organization_id: organizationId,
        entries: [toWire(entry, 'audit-org')],
      },
    });

    expect(res.status).toBe(404);
    expect(await storedCount([entry.id])).toBe(0);
  });
});

describe('GET /api/v1/audit-log with organization_id', () => {
  test('401 without a credential', async () => {
    const res = await testClient
      .get('/api/v1/audit-log')
      .query({ organization_id: organizationId });

    expect(res.status).toBe(401);
  });

  test('403 for an organization key without organizations:ListAuditEntries', async () => {
    const res = await authenticatedTestClient(narrowedKey)
      .get('/api/v1/audit-log')
      .query({ organization_id: organizationId });

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
  });

  test('a project key is refused on the organization', async () => {
    const res = await authenticatedTestClient(projectKey)
      .get('/api/v1/audit-log')
      .query({ organization_id: organizationId });

    expect(res.status).toBe(404);
  });

  test('organization_id with project_id is 400', async () => {
    const res = await authenticatedTestClient(ownerToken)
      .get('/api/v1/audit-log')
      .query({ organization_id: organizationId, project_id: projectId });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
  });
});
