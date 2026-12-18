import { declareOrganizationQuotaRefusals } from 'src/errors';

import {
  type AgentToolTurn,
  startAgentToolTurn,
} from '../../fixtures/agentToolTurn';
import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { freshProjectAndAgent } from '../../fixtures/quotaSeed';
import { proposeCalls } from '../../fixtures/scriptedModel';
import { authenticatedTestClient, testClient } from '../../testClient';

/**
 * `triggers` quotas: the count of trigger records a project, or every project
 * of an organization, holds, refused at the one place a trigger is created.
 */

let turn: AgentToolTurn;
let ownerId: string;
let restrictedToken: string;
let agentId: string;
let firingPolicy: string;
let createTriggerTool: { id: string; name: string };

const PLAN_REFUSAL = {
  code: 'PLAN_LIMIT_REACHED',
  status: 403,
  hint: 'Upgrade the plan to create more triggers.',
  meta: { resource: 'triggers' },
};

const triggerBody = (target: string = agentId) => {
  return {
    name: `capped-${Math.random().toString(36).slice(2)}`,
    type: 'manual',
    target_type: 'agent',
    target_id: target,
    policy_ids: [firingPolicy],
  };
};

const createTrigger = (args: { projectId?: string; agentId?: string } = {}) => {
  return turn
    .api()
    .post('/api/v1/triggers')
    .send({
      project_id: args.projectId ?? turn.projectId,
      ...triggerBody(args.agentId),
    });
};

const triggerCount = async (projectId: string): Promise<number> => {
  const res = await turn
    .api()
    .get(`/api/v1/triggers?project_id=${projectId}&limit=100`);
  expect(res.status).toBe(200);
  return res.body.data.length;
};

const createQuota = (body: Record<string, unknown>, token?: string) => {
  return authenticatedTestClient(token ?? turn.adminToken)
    .post('/api/v1/quotas')
    .send({ metric: 'triggers', window: 'current', ...body });
};

/** Runs `body` under a project `triggers` quota at the project's count plus `headroom`. */
const withProjectQuota = async (
  headroom: number,
  body: (quotaId: string, limit: number) => Promise<void>
): Promise<void> => {
  const limit = (await triggerCount(turn.projectId)) + headroom;
  const quota = await createQuota({
    project_id: turn.projectId,
    scope: 'project',
    limit,
  });
  expect(quota.status).toBe(201);
  try {
    await body(quota.body.id, limit);
  } finally {
    await turn.api().delete(`/api/v1/quotas/${quota.body.id}`);
  }
};

const createOrganization = async (projects: string[]): Promise<string> => {
  const organization = await turn
    .api()
    .post('/api/v1/organizations')
    .send({ name: `Triggers pool ${projects[0]}`, owner_id: ownerId });
  expect(organization.status).toBe(201);
  for (const project of projects) {
    const added = await turn
      .api()
      .put(`/api/v1/organizations/${organization.body.id}/projects/${project}`);
    expect(added.status).toBe(204);
  }
  return organization.body.id;
};

const expectRefused = (
  res: { status: number; body: { error: { code: string; meta: unknown } } },
  limit: number
) => {
  expect(res.status).toBe(429);
  expect(res.body.error.code).toBe('QUOTA_EXCEEDED');
  expect(res.body.error.meta).toMatchObject({
    metric: 'triggers',
    limit,
    used: limit,
  });
};

beforeAll(async () => {
  turn = await startAgentToolTurn({ prefix: 'trigquota' });
  const owner = await setupProjectWithUsers({
    prefix: 'trigquotaowner',
    policyActions: ['quotas:*'],
    createNoPermUser: false,
  });
  ownerId = owner.userId;
  restrictedToken = owner.userToken;
  firingPolicy = await turn.createPolicy({
    statement: [{ effect: 'Allow', action: ['agents:CreateAgentGeneration'] }],
  });
  createTriggerTool = await turn.createTool({
    type: 'builtin',
    execute: undefined,
    parameters: undefined,
    actions: ['create-trigger'],
  });
  agentId = await turn.createAgent({
    tool_bindings: [{ tool_id: createTriggerTool.id }],
  });
  expect((await createTrigger()).status).toBe(201);
});

afterAll(async () => {
  await turn.close();
});

afterEach(() => {
  declareOrganizationQuotaRefusals({ refusals: {} });
});

describe('POST /api/v1/quotas — metric triggers', () => {
  test('201: a project triggers quota reports the count', async () => {
    const count = await triggerCount(turn.projectId);
    await withProjectQuota(5, async (quotaId, limit) => {
      const res = await turn.api().get(`/api/v1/quotas/${quotaId}`);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        id: quotaId,
        metric: 'triggers',
        scope: 'project',
        window: 'current',
        mode: 'enforce',
        limit,
      });
      expect(res.body.current_usage).toEqual({
        window_key: 'current',
        count,
        resets_at: null,
      });
    });
  });

  test('401 without a credential', async () => {
    const res = await testClient.post('/api/v1/quotas').send({
      scope: 'project',
      metric: 'triggers',
      window: 'current',
      limit: 1,
    });
    expect(res.status).toBe(401);
  });

  test.each([
    ['a windowed quota', { window: 'calendar_month' }],
    ['monitor mode', { mode: 'monitor' }],
    ['scope agent', { scope: 'agent' }],
    ['a fractional limit', { limit: 1.5 }],
  ])('400 for %s', async (_label, body) => {
    const res = await createQuota({
      project_id: turn.projectId,
      scope: 'project',
      limit: 10,
      ...body,
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
  });

  test('400 for an organization quota in monitor mode', async () => {
    const fresh = await freshProjectAndAgent({
      adminToken: turn.adminToken,
      name: 'trigquota-org-monitor',
    });
    const organizationId = await createOrganization([fresh.projectPublicId]);
    const res = await createQuota({
      scope: 'organization',
      scope_ref: organizationId,
      limit: 10,
      mode: 'monitor',
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
  });

  test('403: a restricted credential cannot write an organization quota', async () => {
    const fresh = await freshProjectAndAgent({
      adminToken: turn.adminToken,
      name: 'trigquota-org-restricted',
    });
    const organizationId = await createOrganization([fresh.projectPublicId]);
    const res = await createQuota(
      { scope: 'organization', scope_ref: organizationId, limit: 10 },
      restrictedToken
    );
    expect(res.status).toBe(403);
  });
});

describe('PATCH /api/v1/quotas/{quota_id} — metric triggers', () => {
  test('400 for monitor mode', async () => {
    await withProjectQuota(5, async (quotaId) => {
      const res = await turn
        .api()
        .patch(`/api/v1/quotas/${quotaId}`)
        .send({ mode: 'monitor' });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });
  });
});

describe('a project triggers quota at its limit', () => {
  test('refuses a create over REST with 429 QUOTA_EXCEEDED', async () => {
    await withProjectQuota(0, async (quotaId, limit) => {
      const res = await createTrigger();
      expectRefused(res, limit);
      expect(res.body.error.meta.quota_id).toBe(quotaId);
      expect(res.headers['retry-after']).toBeUndefined();
    });
  });

  test('deleting a trigger frees a slot', async () => {
    const victim = await createTrigger();
    expect(victim.status).toBe(201);
    await withProjectQuota(0, async (_quotaId, limit) => {
      expectRefused(await createTrigger(), limit);
      const deleted = await turn
        .api()
        .delete(`/api/v1/triggers/${victim.body.id}`);
      expect(deleted.status).toBe(204);
      expect((await createTrigger()).status).toBe(201);
    });
  });

  test('refuses a builtin create-trigger', async () => {
    await withProjectQuota(0, async (_quotaId, limit) => {
      const res = await turn
        .api()
        .post(`/api/v1/agents/${agentId}/generate?wait=true`)
        .send({
          messages: [
            proposeCalls([
              {
                name: `${createTriggerTool.name}_create-trigger`,
                args: triggerBody(),
              },
            ]),
          ],
        });
      expect(res.status).toBe(200);
      const transcript = await turn
        .api()
        .get(`/api/v1/generations/${res.body.id}/transcript`);
      const [refused] = transcript.body.steps[0].tool_results;
      expect(refused.result.status).toBe(429);
      expect(refused.result.error.code).toBe('QUOTA_EXCEEDED');
      expect(refused.result.error.meta).toMatchObject({
        metric: 'triggers',
        limit,
        used: limit,
      });
    });
  });

  test("refuses a formation's trigger", async () => {
    await withProjectQuota(0, async () => {
      const res = await turn
        .api()
        .post('/api/v1/formations')
        .send({
          project_id: turn.projectId,
          name: `trigquota-${Math.random().toString(36).slice(2)}`,
          template: {
            resources: {
              Capped: { type: 'trigger', properties: triggerBody() },
            },
          },
        });
      expect(res.status).toBe(201);
      expect(res.body.status).toBe('failed');
      expect(res.body.error.code).toBe('QUOTA_EXCEEDED');
    });
  });

  test('concurrent creates never pass the limit', async () => {
    await withProjectQuota(2, async () => {
      const results = await Promise.all(
        Array.from({ length: 6 }, () => {
          return createTrigger();
        })
      );
      const statuses = results
        .map((res) => {
          return res.status;
        })
        .sort();
      expect(statuses).toEqual([201, 201, 429, 429, 429, 429]);
    });
  });
});

describe('an organization triggers quota', () => {
  const organizationOf = async (name: string) => {
    const first = await freshProjectAndAgent({
      adminToken: turn.adminToken,
      name: `${name}-a`,
    });
    const second = await freshProjectAndAgent({
      adminToken: turn.adminToken,
      name: `${name}-b`,
    });
    const organizationId = await createOrganization([
      first.projectPublicId,
      second.projectPublicId,
    ]);
    const triggerIn = (fresh: typeof first) => {
      return createTrigger({
        projectId: fresh.projectPublicId,
        agentId: fresh.agentPublicId,
      });
    };
    const quota = await createQuota({
      scope: 'organization',
      scope_ref: organizationId,
      limit: 2,
    });
    expect(quota.status).toBe(201);
    return { first, second, quota: quota.body, triggerIn };
  };

  test('sums every project and refuses with 429 QUOTA_EXCEEDED unregistered', async () => {
    const org = await organizationOf('trigquota-org-sum');
    expect((await org.triggerIn(org.first)).status).toBe(201);
    expect((await org.triggerIn(org.second)).status).toBe(201);

    const res = await org.triggerIn(org.first);
    expectRefused(res, 2);
    expect(res.body.error.meta.quota_id).toBeUndefined();

    const read = await turn.api().get(`/api/v1/quotas/${org.quota.id}`);
    expect(read.body.current_usage.count).toBe(2);
  });

  test('refuses with the registered refusal', async () => {
    declareOrganizationQuotaRefusals({ refusals: { triggers: PLAN_REFUSAL } });
    const org = await organizationOf('trigquota-org-registered');
    expect((await org.triggerIn(org.first)).status).toBe(201);
    expect((await org.triggerIn(org.second)).status).toBe(201);

    const res = await org.triggerIn(org.second);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('PLAN_LIMIT_REACHED');
    expect(res.body.error.meta).toEqual({
      resource: 'triggers',
      metric: 'triggers',
      limit: 2,
      used: 2,
    });
  });

  test("a deleted project's triggers stop counting", async () => {
    const org = await organizationOf('trigquota-org-deleted');
    expect((await org.triggerIn(org.first)).status).toBe(201);
    expect((await org.triggerIn(org.second)).status).toBe(201);
    expectRefused(await org.triggerIn(org.first), 2);

    const deleted = await turn
      .api()
      .delete(`/api/v1/projects/${org.second.projectPublicId}?force=true`);
    expect(deleted.status).toBe(204);
    expect((await org.triggerIn(org.first)).status).toBe(201);
  });
});
