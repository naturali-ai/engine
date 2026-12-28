import { db } from 'src/db';
import { wakeDueSupervisions } from 'src/lib/supervisionClock';
import { findDue } from 'src/lib/supervisionDue';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { captureEvents } from '../../fixtures/eventCapture';
import { decodeJwtClaims } from '../../fixtures/jwtClaims';
import { holdsThroughout, pollFor } from '../../fixtures/poll';
import {
  closeSupervisions,
  conformanceKind,
  createServiceKey,
  restockConfig,
  setBehind,
} from '../../fixtures/supervisions';
import { authenticatedTestClient } from '../../testClient';

describe('the clock, while what it wakes waits', () => {
  let adminToken: string;
  let projectId: string;
  let otherProjectId: string;
  let subjects = 0;
  /** Ahead of the time, so that each round signals. */
  let minutes = 0;

  /** Due at once, as every new one is. */
  const create = async (
    project_id: string,
    key = 'restock'
  ): Promise<string> => {
    subjects += 1;
    const id = String(decodeJwtClaims(adminToken).publicId);
    const person = { type: 'user', id };
    const { status, body } = await authenticatedTestClient(adminToken)
      .post('/api/v1/supervisions')
      .send({
        project_id,
        kind: { key, version: 1 },
        config: restockConfig({ subject: `turn:${subjects}`, person }),
      });
    expect(status).toBe(201);
    return body.id;
  };

  /** Stops their wakes and not their claims. */
  const whileHeld = async (ids: string[], during: () => Promise<void>) => {
    await db.sequelize.transaction(async (transaction) => {
      await db.sequelize.query(
        'SELECT FROM supervisions WHERE public_id IN (:ids) FOR KEY SHARE',
        { replacements: { ids }, transaction }
      );
      await during();
    });
  };

  const waiting = async (): Promise<number> => {
    const [rows] = await db.sequelize.query(
      `SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`
    );
    return rows.length;
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'supervisionclockturns',
      policyActions: [],
      createOtherProject: true,
    });
    ({ adminToken, projectId } = setup);
    otherProjectId = setup.otherProjectId as string;
    for (const [project_id, key] of [
      [projectId, 'restock'],
      [otherProjectId, 'restock'],
      [otherProjectId, 'restock-next'],
    ]) {
      const content = { ...conformanceKind('restock'), key };
      const { status } = await authenticatedTestClient(adminToken)
        .post('/api/v1/supervision-kinds')
        .send({ project_id, content });
      expect(status).toBe(201);
    }
  }, 60_000);

  afterEach(closeSupervisions);

  test.each([
    ['is not said', undefined],
    ['is none', '0'],
  ])(
    'leaves half of the connections where the number of workers %s',
    async (_, workers) => {
      const before = await db.SupervisionRecord.count();
      const pool = jest.replaceProperty(db.sequelize.options, 'pool', {
        max: 4,
      });
      const ids = [
        await create(projectId),
        await create(projectId),
        await create(projectId),
      ];
      try {
        if (workers) process.env.SUPERVISION_CLOCK_WORKERS = workers;
        await whileHeld(ids, async () => {
          expect(await wakeDueSupervisions()).toBe(3);
          await pollFor({
            read: waiting,
            pick: (count) => {
              return count === 2 || undefined;
            },
          });
          await holdsThroughout({
            read: waiting,
            check: (count) => {
              expect(count).toBeLessThanOrEqual(2);
            },
          });
        });
      } finally {
        delete process.env.SUPERVISION_CLOCK_WORKERS;
        pool.restore();
      }
      // One that waited too long for its lock is left to a later round.
      await pollFor({
        read: async () => {
          await wakeDueSupervisions();
          return db.SupervisionRecord.count();
        },
        pick: (count) => {
          return count === before + 3 || undefined;
        },
      });
    }
  );

  test('says each decision it takes', async () => {
    const id = await create(projectId);
    const events = await captureEvents({
      type: 'supervisions.decided',
      where: ({ resourceId }) => {
        return resourceId === id;
      },
      action: wakeDueSupervisions,
    });
    expect(events).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({ id, generation: 1 }),
      }),
    ]);
  });

  test('tries first the one it did not try', async () => {
    const both = [await create(projectId), await create(otherProjectId)];
    const next = async () => {
      const [{ public_id }] = await findDue({ limit: 1 });
      return public_id;
    };
    const first = await next();
    await setBehind('wake_attempted_at = now()', first);
    expect([first, await next()].sort()).toEqual(both.sort());
  });

  test('is late since what it reads moved, what held it ended, or it last decided', async () => {
    const id = await create(projectId);
    await setBehind(
      `held = true, next_wake_at = NULL,
       last_evaluated_at = now() - interval '1 hour'`,
      id
    );
    const lateness = async () => {
      return (await findDue({ limit: 1 }))[0].most_late_ms;
    };
    expect(await lateness()).toBeGreaterThanOrEqual(3_600_000);
    const admin = authenticatedTestClient(adminToken);
    const { body } = await admin
      .post('/api/v1/action-stops')
      .send({ project_id: projectId, reason: 'x' });
    await admin.post(`/api/v1/action-stops/${body.id}/release`);
    expect(await lateness()).toBeLessThan(3_600_000);

    await setBehind('held = false', id);
    const { subject } = await db.Supervision.findOne({
      where: { publicId: id },
      rejectOnEmpty: true,
    });
    const service = 'meter';
    const { key } = await createServiceKey({ adminToken, projectId, service });
    const { status } = await authenticatedTestClient(key)
      .post('/api/v1/observations')
      .send({
        project_id: projectId,
        subject,
        name: 'stock.level',
        value: { qty: 15 },
        observed_at: new Date().toISOString(),
      });
    expect(status).toBe(201);
    expect(await lateness()).toBeLessThan(3_600_000);
  });

  const close = async (id: string) => {
    const { status } = await authenticatedTestClient(adminToken)
      .post(`/api/v1/supervisions/${id}/events`)
      .send({ event: { id: 'end', type: 'close' }, expected_generation: 0 });
    expect(status).toBe(200);
  };

  const deleteProject = async () => {
    const { status } = await authenticatedTestClient(adminToken).delete(
      `/api/v1/projects/${otherProjectId}?force=true`
    );
    expect(status).toBe(204);
  };

  /** As a newer server leaves it, where this one still runs. */
  const upgradeKind = async () => {
    await db.sequelize.query(
      `SET LOCAL session_replication_role = replica;
       UPDATE supervision_kind_versions
          SET content = replace(content::text, 'control/', 'control/9')::json,
              digest = reverse(digest)
        WHERE key = 'restock-next'`
    );
  };

  /** Deleted last: it leaves no project to create the other in. */
  test.each([
    ['closed', 'restock', close],
    ['of a kind to come', 'restock-next', upgradeKind],
    ['deleted', 'restock', deleteProject],
  ])('passes over one that is %s before its turn', async (_, key, end) => {
    const out = jest.spyOn(console, 'log').mockReturnValue();
    const err = jest.spyOn(console, 'error').mockReturnValue();
    process.env.SUPERVISION_CLOCK_WORKERS = '1';
    try {
      await whileHeld([await create(projectId)], async () => {
        expect(await wakeDueSupervisions()).toBe(1);
        const id = await create(otherProjectId, key);
        expect(await wakeDueSupervisions()).toBe(1);
        await end(id);
      });

      const line = await pollFor({
        read: async () => {
          minutes += 2;
          const now = new Date(Date.now() + minutes * 60_000);
          await wakeDueSupervisions({ now });
          return JSON.parse(out.mock.lastCall?.[0]);
        },
        pick: (said) => {
          return said.waiting === 0 ? said : undefined;
        },
      });
      expect(line).toMatchObject({ event: 'supervision_clock', failed: 0 });
      expect(err).not.toHaveBeenCalled();
    } finally {
      delete process.env.SUPERVISION_CLOCK_WORKERS;
      out.mockRestore();
      err.mockRestore();
    }
  });
});
