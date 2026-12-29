import { db } from 'src/db';
import { declareOrganizationQuotaRefusals } from 'src/errors';
import * as auditor from 'src/lib/auditor';
import type { NaturaliEngineEvent } from 'src/lib/eventBus';
import * as windowCounters from 'src/lib/quotaWindowCounters';
import * as recordEvents from 'src/lib/recordEvents';
import { flushRequestCounters } from 'src/lib/usageRequests';

import {
  ACTOR_TOKEN_TEST_AUDIENCE,
  withActorTokens,
} from '../../fixtures/actorTokenEnv';
import { setupProjectWithUsers, testGrant } from '../../fixtures/bootstrap';
import { captureEvents } from '../../fixtures/eventCapture';
import { pollUntil } from '../../fixtures/poll';
import { stampedLastMonth } from '../../fixtures/requestClock';
import { authenticatedTestClient } from '../../testClient';

/** A counted sequence never crosses this window's boundary in a test run. */
const COUNTED_WINDOW = 'calendar_month';
const LIMIT = 2;

/** A project and a key bound to it, whose requests are the project's. */
type Tenant = { projectId: string; key: string };

describe("Quotas — an organization's requests, per project", () => {
  let adminToken: string;
  let userToken: string;
  let ownerId: string;

  const admin = () => {
    return authenticatedTestClient(adminToken);
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'orgrequests',
      policyActions: ['quotas:*'],
      createNoPermUser: false,
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;
    ownerId = setup.userId;
  });

  const createTenant = async (name: string): Promise<Tenant> => {
    const project = await admin().post('/api/v1/projects').send({ name });
    expect(project.status).toBe(201);
    const key = await admin()
      .post('/api/v1/api-keys')
      .send({ name, project_id: project.body.id });
    expect(key.status).toBe(201);
    return { projectId: project.body.id, key: key.body.key };
  };

  const createOrganization = async (tenants: Tenant[]): Promise<string> => {
    const organization = await admin()
      .post('/api/v1/organizations')
      .send({ name: `Requests ${tenants[0].projectId}`, owner_id: ownerId });
    expect(organization.status).toBe(201);
    for (const { projectId } of tenants) {
      const added = await admin().put(
        `/api/v1/organizations/${organization.body.id}/projects/${projectId}`
      );
      expect(added.status).toBe(204);
    }
    return organization.body.id;
  };

  const createOrganizationQuota = (args: {
    organizationId: string;
    token?: string;
    body?: Record<string, unknown>;
  }) => {
    return authenticatedTestClient(args.token ?? adminToken)
      .post('/api/v1/quotas')
      .send({
        scope: 'organization',
        scope_ref: args.organizationId,
        metric: 'requests',
        window: COUNTED_WINDOW,
        limit: LIMIT,
        mode: 'monitor',
        ...args.body,
      });
  };

  /** An organization of `names.length` projects under one quota of `mode`. */
  const withQuota = async (args: {
    mode: 'enforce' | 'monitor';
    names: string[];
  }) => {
    const tenants: Tenant[] = [];
    for (const name of args.names) tenants.push(await createTenant(name));
    const organizationId = await createOrganization(tenants);
    const quota = await createOrganizationQuota({
      organizationId,
      body: { mode: args.mode },
    });
    expect(quota.status).toBe(201);
    return { tenants, organizationId, quotaId: quota.body.id as string };
  };

  const monitored = (...names: string[]) => {
    return withQuota({ mode: 'monitor', names });
  };

  const enforced = (...names: string[]) => {
    return withQuota({ mode: 'enforce', names });
  };

  /** One request of a credential, whatever it is answered. */
  const send = (token: string) => {
    return authenticatedTestClient(token).get('/api/v1/quotas');
  };

  const mintActorToken = async (projectId: string): Promise<string> => {
    const actor = await admin()
      .post('/api/v1/actors')
      .send({ project_id: projectId, name: 'or-actor' });
    expect(actor.status).toBe(201);
    const minted = await admin()
      .post('/api/v1/actor-tokens')
      .send({
        actor_id: actor.body.id,
        audience: ACTOR_TOKEN_TEST_AUDIENCE,
        policy_ids: await testGrant({ token: adminToken }),
      });
    expect(minted.status).toBe(201);
    return minted.body.access_token;
  };

  /** An active trigger that fires on each conversation created. */
  const createConversationTrigger = async (
    projectId: string
  ): Promise<string> => {
    const target = await admin()
      .post('/api/v1/orchestrations')
      .send({
        project_id: projectId,
        name: 'or-firing',
        nodes: [{ id: 'done', type: 'transform', expression: { var: '' } }],
        edges: [],
      });
    expect(target.status).toBe(201);
    const trigger = await admin()
      .post('/api/v1/triggers')
      .send({
        project_id: projectId,
        name: 'or-firing',
        type: 'event',
        events: ['conversations.created'],
        policy_ids: await testGrant({ token: adminToken }),
        target_type: 'orchestration',
        target_id: target.body.id,
      });
    expect(trigger.status).toBe(201);
    return trigger.body.id;
  };

  const createConversations = async (args: {
    projectId: string;
    times: number;
  }): Promise<void> => {
    for (let i = 0; i < args.times; i += 1) {
      const conversation = await admin()
        .post('/api/v1/conversations')
        .send({ project_id: args.projectId });
      expect(conversation.status).toBe(201);
    }
  };

  /** `times` requests of a project's key, each of which must be served. */
  const request = async (tenant: Tenant, times: number): Promise<void> => {
    for (let i = 0; i < times; i += 1) {
      const res = await authenticatedTestClient(tenant.key).get(
        '/api/v1/quotas'
      );
      expect(res.status).toBe(200);
    }
  };

  /** The `quotas.exceeded` events of one quota `action` causes, and no more. */
  const breaches = (args: {
    quotaId: string;
    action: () => Promise<unknown>;
    count: number;
  }): Promise<NaturaliEngineEvent[]> => {
    return captureEvents({
      type: 'quotas.exceeded',
      where: (event) => {
        return event.resourceId === args.quotaId;
      },
      action: args.action,
      count: args.count,
      settle: true,
    });
  };

  /** Every breach result of a project, whatever its outcome; no intent. */
  const monitorAudits = async (projectId: string) => {
    const audit = await admin()
      .get('/api/v1/audit-log')
      .query({ project_id: projectId, action: 'quotas:MonitorBreach' });
    expect(audit.status).toBe(200);
    return audit.body.data.filter((entry: { outcome: string }) => {
      return entry.outcome !== 'pending';
    });
  };

  const outcomes = async (projectId: string): Promise<string[]> => {
    const entries = await monitorAudits(projectId);
    return entries.map((entry: { outcome: string }) => {
      return entry.outcome;
    });
  };

  const createProjectQuota = async (args: {
    tenant: Tenant;
    body?: Record<string, unknown>;
  }): Promise<string> => {
    const quota = await admin()
      .post('/api/v1/quotas')
      .send({
        project_id: args.tenant.projectId,
        scope: 'project',
        metric: 'requests',
        window: COUNTED_WINDOW,
        limit: LIMIT,
        mode: 'enforce',
        ...args.body,
      });
    expect(quota.status).toBe(201);
    return quota.body.id;
  };

  const usageCount = async (quotaId: string): Promise<number> => {
    const quota = await admin().get(`/api/v1/quotas/${quotaId}`);
    expect(quota.status).toBe(200);
    return quota.body.current_usage.count;
  };

  describe('POST /api/v1/quotas', () => {
    test('201 in monitor mode, and a read reports no single usage', async () => {
      const { quotaId, organizationId, tenants } = await monitored('or-create');
      await request(tenants[0], 1);

      const read = await admin().get(`/api/v1/quotas/${quotaId}`);

      expect(read.status).toBe(200);
      expect(read.body).toMatchObject({
        project_id: null,
        scope: 'organization',
        scope_ref: organizationId,
        metric: 'requests',
        window: COUNTED_WINDOW,
        limit: LIMIT,
        mode: 'monitor',
        current_usage: null,
      });
    });

    test.each([['enforce'], [undefined]])(
      '201 in enforce mode for mode %s',
      async (mode) => {
        const organizationId = await createOrganization([
          await createTenant(`or-mode-${mode}`),
        ]);

        const res = await createOrganizationQuota({
          organizationId,
          body: { mode },
        });

        expect(res.status).toBe(201);
        expect(res.body.mode).toBe('enforce');
      }
    );

    test('403 for a project credential and for the organization key', async () => {
      const tenant = await createTenant('or-403');
      const organizationId = await createOrganization([tenant]);
      const organizationKey = await admin()
        .post('/api/v1/api-keys')
        .send({ name: 'or-403', organization_id: organizationId });
      expect(organizationKey.status).toBe(201);

      for (const token of [userToken, tenant.key, organizationKey.body.key]) {
        const res = await createOrganizationQuota({ organizationId, token });
        expect(res.status).toBe(403);
      }
    });
  });

  describe('PATCH /api/v1/quotas/{quota_id}', () => {
    test('switched to enforce it refuses, and back to monitor it serves', async () => {
      const { tenants, quotaId } = await monitored('or-patch');
      await request(tenants[0], LIMIT + 1);
      const setMode = async (mode: string) => {
        const res = await admin()
          .patch(`/api/v1/quotas/${quotaId}`)
          .send({ mode });
        expect(res.status).toBe(200);
        expect(res.body.mode).toBe(mode);
      };

      await setMode('enforce');
      expect((await send(tenants[0].key)).status).toBe(429);

      await setMode('monitor');
      await request(tenants[0], 1);
    });
  });

  describe('enforcing', () => {
    afterEach(() => {
      declareOrganizationQuotaRefusals({ refusals: {} });
    });

    test("past the limit is 429 QUOTA_EXCEEDED, on the project's own count", async () => {
      const { tenants } = await enforced('or-enforce-a', 'or-enforce-b');
      const [a, b] = tenants;
      await request(a, LIMIT);

      const refused = await send(a.key);

      expect(refused.status).toBe(429);
      expect(refused.body.error.code).toBe('QUOTA_EXCEEDED');
      expect(refused.body.error.message).toBe(
        `The project has made its ${LIMIT} requests for this window.`
      );
      const { meta } = refused.body.error;
      expect(meta).toEqual({
        metric: 'requests',
        limit: LIMIT,
        used: LIMIT + 1,
        window: COUNTED_WINDOW,
        resets_at: expect.any(String),
      });
      const untilReset = (Date.parse(meta.resets_at) - Date.now()) / 1000;
      const retryAfter = Number(refused.headers['retry-after']);
      expect(Math.abs(retryAfter - untilReset)).toBeLessThan(5);

      await request(b, LIMIT);
    });

    test('the refusal is the one the deployment registers', async () => {
      const { tenants } = await enforced('or-registered');
      declareOrganizationQuotaRefusals({
        refusals: {
          requests: {
            code: 'PLAN_RATE_REACHED',
            status: 429,
            hint: 'Move to a plan with more requests.',
            meta: { resource: 'requests' },
          },
        },
      });
      await request(tenants[0], LIMIT);

      const refused = await send(tenants[0].key);

      expect(refused.status).toBe(429);
      expect(refused.body.error).toMatchObject({
        code: 'PLAN_RATE_REACHED',
        hint: 'Move to a plan with more requests.',
        meta: { resource: 'requests', metric: 'requests', limit: LIMIT },
      });
      expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
    });

    test('the next window admits again', async () => {
      const { tenants } = await enforced('or-next-window');
      await stampedLastMonth(async () => {
        await request(tenants[0], LIMIT);
        expect((await send(tenants[0].key)).status).toBe(429);
      });

      await request(tenants[0], LIMIT);
    });

    test('concurrent requests are served exactly up to the limit', async () => {
      const { tenants } = await enforced('or-exact');

      const answers = await Promise.all(
        Array.from({ length: 8 }, () => {
          return send(tenants[0].key);
        })
      );

      const served = answers.filter((answer) => {
        return answer.status === 200;
      });
      expect(served).toHaveLength(LIMIT);
    });

    test('a breach gives one notice and no monitor audit entry', async () => {
      const { tenants, quotaId } = await enforced('or-enforce-notice');

      const fired = await breaches({
        quotaId,
        count: 1,
        action: async () => {
          await request(tenants[0], LIMIT);
          await send(tenants[0].key);
          await send(tenants[0].key);
        },
      });

      expect(fired).toHaveLength(1);
      expect(fired[0].projectPublicId).toBe(tenants[0].projectId);
      expect(await outcomes(tenants[0].projectId)).toEqual([]);
    });

    test("a project's own breach answers before its organization's", async () => {
      const { tenants } = await enforced('or-enforce-both');
      const own = await createProjectQuota({ tenant: tenants[0] });
      await request(tenants[0], LIMIT);

      const refused = await send(tenants[0].key);

      expect(refused.status).toBe(429);
      expect(refused.body.error.meta.quota_id).toBe(own);
    });

    test("an actor token's requests are refused, a signed-in user's are not", async () => {
      await withActorTokens(async () => {
        const { tenants } = await enforced('or-enforce-actor');
        const { projectId } = tenants[0];
        const token = await mintActorToken(projectId);
        const list = () => {
          return authenticatedTestClient(token).get('/api/v1/sessions');
        };
        for (let i = 0; i < LIMIT; i += 1) {
          expect((await list()).status).toBe(200);
        }

        const refused = await list();

        expect(refused.status).toBe(429);
        expect(refused.body.error.code).toBe('QUOTA_EXCEEDED');
        expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
        expect((await send(tenants[0].key)).status).toBe(429);
        const signedIn = await admin().get(
          `/api/v1/quotas?project_id=${projectId}`
        );
        expect(signedIn.status).toBe(200);
      });
    });

    test('a request that cannot be counted is served', async () => {
      await withActorTokens(async () => {
        const { tenants } = await enforced('or-enforce-open');
        const token = await mintActorToken(tenants[0].projectId);
        await request(tenants[0], LIMIT);
        expect((await send(tenants[0].key)).status).toBe(429);
        // Sanctioned force-failure stub: no real write fails on demand.
        const spy = jest
          .spyOn(windowCounters, 'incrementCounter')
          .mockRejectedValue(new Error('store down'));
        try {
          await request(tenants[0], 1);
          const asActor =
            await authenticatedTestClient(token).get('/api/v1/sessions');
          expect(asActor.status).toBe(200);
        } finally {
          spy.mockRestore();
        }
      });
    });

    test('an event trigger firing past the limit is refused', async () => {
      const { tenants } = await enforced('or-enforce-firing');
      const { projectId } = tenants[0];
      const triggerId = await createConversationTrigger(projectId);

      await createConversations({ projectId, times: LIMIT + 1 });

      const firings = await pollUntil<{ status: string; error: unknown }[]>({
        read: async () => {
          const res = await admin()
            .get('/api/v1/trigger-firings')
            .query({ trigger_id: triggerId });
          expect(res.status).toBe(200);
          return res.body.data;
        },
        done: (listed) => {
          const settled = listed.filter((firing) => {
            return ['completed', 'failed'].includes(firing.status);
          });
          return settled.length > LIMIT;
        },
      });
      const refused = firings.filter((firing) => {
        return firing.status === 'failed';
      });
      expect(refused).toHaveLength(1);
      expect(refused[0].error).toMatchObject({ code: 'QUOTA_EXCEEDED' });
    });
  });

  describe('counting', () => {
    test('each project has its own count and one notice naming it', async () => {
      const { tenants, quotaId, organizationId } = await monitored(
        'or-count-a',
        'or-count-b'
      );
      const [a, b] = tenants;

      // Four requests over the two projects, neither past its own limit.
      const under = await breaches({
        quotaId,
        count: 0,
        action: async () => {
          await request(a, LIMIT);
          await request(b, LIMIT);
        },
      });
      expect(under).toEqual([]);

      const fired = await breaches({
        quotaId,
        count: 2,
        action: async () => {
          await request(a, 3);
          await request(b, 3);
        },
      });

      expect(
        fired.map((event) => {
          return event.projectPublicId;
        })
      ).toEqual([a.projectId, b.projectId]);
      for (const event of fired) {
        expect(event.data).toMatchObject({
          id: quotaId,
          scope: 'organization',
          scope_ref: organizationId,
          current_usage: null,
          window_key: new Date().toISOString().slice(0, 7),
          observed_value: LIMIT + 1,
        });
      }
      for (const { projectId } of tenants) {
        const audits = await monitorAudits(projectId);
        expect(audits).toHaveLength(1);
        expect(audits[0]).toMatchObject({
          project_id: projectId,
          outcome: 'success',
          detail: { metric: 'requests', observed_value: LIMIT + 1 },
        });
      }
    });

    test('concurrent requests pass the limit once', async () => {
      const { tenants, quotaId } = await monitored('or-concurrent');

      const fired = await breaches({
        quotaId,
        count: 1,
        action: () => {
          return Promise.all(
            Array.from({ length: 8 }, () => {
              return request(tenants[0], 1);
            })
          );
        },
      });

      expect(fired).toHaveLength(1);
      expect(await outcomes(tenants[0].projectId)).toEqual(['success']);
    });

    test('two requests that both find no notice give one', async () => {
      const { tenants, quotaId } = await monitored('or-claim');
      await request(tenants[0], LIMIT);
      // Holds each claim until both requests have counted, then lets it through.
      const claim = db.QuotaWindowCounter.update.bind(db.QuotaWindowCounter);
      let bothCounted: () => void = () => {};
      const counted = new Promise<void>((resolve) => {
        bothCounted = resolve;
      });
      let arrived = 0;
      const spy = jest
        .spyOn(db.QuotaWindowCounter, 'update')
        .mockImplementation(async (...args) => {
          arrived += 1;
          if (arrived === 2) bothCounted();
          await counted;
          return claim(...args);
        });

      const fired = await breaches({
        quotaId,
        count: 1,
        action: async () => {
          try {
            await Promise.all([request(tenants[0], 1), request(tenants[0], 1)]);
          } finally {
            spy.mockRestore();
          }
        },
      });

      expect(arrived).toBe(2);
      expect(fired).toHaveLength(1);
      expect(await outcomes(tenants[0].projectId)).toEqual(['success']);
    });

    test.each([
      {
        failing: 'audit entry',
        // Sanctioned force-failure stub: no real write fails on demand.
        fail: () => {
          return jest
            .spyOn(auditor, 'beginSystemAudited')
            .mockRejectedValueOnce(new Error('store down'));
        },
        audited: ['success'],
      },
      {
        failing: 'event',
        fail: () => {
          return jest
            .spyOn(recordEvents, 'emitLoadedRecordEvent')
            .mockRejectedValueOnce(new Error('store down'));
        },
        audited: ['success', 'failure'],
      },
    ])(
      'a notice whose $failing is not stored fires on the next request',
      async ({ failing, fail, audited }) => {
        const { tenants, quotaId } = await monitored(`or-lost ${failing}`);
        await request(tenants[0], LIMIT);
        const spy = fail();

        const fired = await breaches({
          quotaId,
          count: 1,
          action: async () => {
            try {
              await request(tenants[0], 3);
            } finally {
              spy.mockRestore();
            }
          },
        });

        expect(fired).toHaveLength(1);
        expect(fired[0].data.observed_value).toBe(LIMIT + 2);
        expect(await outcomes(tenants[0].projectId)).toEqual(audited);
      }
    );

    test('a changed limit re-arms the notice, lowered or raised', async () => {
      const { tenants, quotaId } = await monitored('or-rearm');
      const setLimit = async (limit: number) => {
        const res = await admin()
          .patch(`/api/v1/quotas/${quotaId}`)
          .send({ limit });
        expect(res.status).toBe(200);
      };
      const observed = async (times: number) => {
        const fired = await breaches({
          quotaId,
          count: 1,
          action: () => {
            return request(tenants[0], times);
          },
        });
        return fired.map((event) => {
          return event.data.observed_value;
        });
      };

      expect(await observed(4)).toEqual([LIMIT + 1]);
      await setLimit(1);
      expect(await observed(2)).toEqual([5]);
      await setLimit(7);
      expect(await observed(3)).toEqual([8]);
    });

    test("a request of a past window clears no project's current count", async () => {
      const { tenants, quotaId } = await monitored('or-late');
      await request(tenants[0], LIMIT);
      await stampedLastMonth(() => {
        return request(tenants[0], 1);
      });

      const fired = await breaches({
        quotaId,
        count: 1,
        action: () => {
          return request(tenants[0], 2);
        },
      });

      expect(fired).toHaveLength(1);
      expect(fired[0].data.observed_value).toBe(LIMIT + 1);
    });

    test("a request of a past window clears no project quota's current count", async () => {
      const tenant = await createTenant('or-late-own');
      const own = await createProjectQuota({ tenant });
      await request(tenant, LIMIT);
      await stampedLastMonth(() => {
        return request(tenant, 1);
      });

      const refused = await authenticatedTestClient(tenant.key).get(
        '/api/v1/quotas'
      );

      expect(refused.status).toBe(429);
      expect(await usageCount(own)).toBe(LIMIT + 1);
    });

    test("a window turning over for one project keeps another's count", async () => {
      const { tenants, quotaId } = await monitored('or-turn-a', 'or-turn-b');
      const [a, b] = tenants;
      await request(a, LIMIT);
      await request(b, LIMIT);

      // Moves only a's counter into a past window: its next request opens one.
      const project = await db.Project.findOne({
        where: { publicId: a.projectId },
        rejectOnEmpty: true,
      });
      const quota = await db.Quota.findOne({
        where: { publicId: quotaId },
        rejectOnEmpty: true,
      });
      const counters = await db.QuotaWindowCounter.findAll({
        where: { quotaId: quota.get('id') },
      });
      const current = new Date().toISOString().slice(0, 7);
      const [turned] = counters.filter((counter) => {
        return counter.windowKey === `${project.get('id')}:${current}`;
      });
      await db.QuotaWindowCounter.update(
        { windowKey: turned.windowKey.replace(current, '2020-01') },
        { where: { quotaId: quota.get('id'), windowKey: turned.windowKey } }
      );

      const fired = await breaches({
        quotaId,
        count: 1,
        action: async () => {
          await request(a, 1);
          await request(b, 1);
        },
      });

      expect(fired).toHaveLength(1);
      expect(fired[0].projectPublicId).toBe(b.projectId);
      const left = await db.QuotaWindowCounter.findAll({
        where: { quotaId: quota.get('id') },
      });
      expect(
        left
          .map((counter) => {
            return Number(counter.count);
          })
          .sort()
      ).toEqual([1, LIMIT + 1]);
    });

    test("a request counts in its project's quota and the organization's", async () => {
      const { tenants, quotaId } = await monitored('or-both');
      const own = await createProjectQuota({ tenant: tenants[0] });

      const fired = await breaches({
        quotaId,
        count: 1,
        action: async () => {
          await request(tenants[0], LIMIT);
          const refused = await authenticatedTestClient(tenants[0].key).get(
            '/api/v1/quotas'
          );
          expect(refused.status).toBe(429);
          expect(refused.body.error.meta.quota_id).toBe(own);
        },
      });

      expect(fired).toHaveLength(1);
      expect(await usageCount(own)).toBe(LIMIT + 1);
    });

    test.each([
      {
        failing: 'notice',
        // Sanctioned force-failure stub: no real write fails on demand.
        fail: () => {
          return jest
            .spyOn(db.QuotaWindowCounter, 'update')
            .mockRejectedValue(new Error('store down'));
        },
      },
      {
        failing: 'count',
        fail: () => {
          return jest
            .spyOn(windowCounters, 'incrementCounter')
            .mockRejectedValueOnce(new Error('store down'));
        },
      },
    ])(
      "a $failing that fails lets no request past its project's limit",
      async ({ failing, fail }) => {
        const { tenants } = await monitored(`or-open ${failing}`);
        const own = await createProjectQuota({ tenant: tenants[0] });
        await request(tenants[0], LIMIT);
        const spy = fail();
        try {
          const res = await authenticatedTestClient(tenants[0].key).get(
            '/api/v1/quotas'
          );
          expect(res.status).toBe(429);
        } finally {
          spy.mockRestore();
        }
        expect(await usageCount(own)).toBe(LIMIT + 1);
      }
    );

    test('a project outside the organization is not counted', async () => {
      const { quotaId } = await monitored('or-inside');
      const outside = await createTenant('or-outside');

      const fired = await breaches({
        quotaId,
        count: 0,
        action: () => {
          return request(outside, LIMIT + 1);
        },
      });

      expect(fired).toEqual([]);
    });

    test("a signed-in user's requests are not counted", async () => {
      const { tenants, quotaId } = await monitored('or-login');

      const fired = await breaches({
        quotaId,
        count: 0,
        action: async () => {
          for (let i = 0; i <= LIMIT; i += 1) {
            const res = await admin().get(
              `/api/v1/quotas?project_id=${tenants[0].projectId}`
            );
            expect(res.status).toBe(200);
          }
        },
      });

      expect(fired).toEqual([]);
    });

    test('an event trigger firing is counted', async () => {
      const { tenants, quotaId } = await monitored('or-firing');
      const { projectId } = tenants[0];
      await createConversationTrigger(projectId);

      const fired = await breaches({
        quotaId,
        count: 1,
        action: () => {
          return createConversations({ projectId, times: LIMIT + 1 });
        },
      });

      expect(fired).toHaveLength(1);
    });
  });

  test('an actor token counts here, in no other quota and in no meter', async () => {
    await withActorTokens(async () => {
      const { tenants, quotaId } = await monitored('or-actor');
      const { projectId } = tenants[0];
      const own = await createProjectQuota({
        tenant: tenants[0],
        body: { limit: 1 },
      });
      const perKey = await createProjectQuota({
        tenant: tenants[0],
        body: { scope: 'api_key', limit: 1 },
      });
      const token = await mintActorToken(projectId);
      await flushRequestCounters({ now: new Date() });

      const fired = await breaches({
        quotaId,
        count: 1,
        action: async () => {
          for (let i = 0; i <= LIMIT; i += 1) {
            const res =
              await authenticatedTestClient(token).get('/api/v1/sessions');
            expect(res.status).toBe(200);
          }
        },
      });

      expect(fired).toHaveLength(1);
      expect(fired[0].projectPublicId).toBe(projectId);
      expect(await usageCount(own)).toBe(0);
      expect(await usageCount(perKey)).toBe(0);
      expect(await flushRequestCounters({ now: new Date() })).toBe(0);
    });
  });
});
