import { db } from 'src/db';
import { wakeDueSupervisions } from 'src/lib/supervisionClock';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { decodeJwtClaims } from '../../fixtures/jwtClaims';
import { holdsThroughout, pollFor } from '../../fixtures/poll';
import {
  closeSupervisions,
  conformanceKind,
  restockConfig,
} from '../../fixtures/supervisions';
import { authenticatedTestClient } from '../../testClient';

describe('the clock, while what it wakes waits', () => {
  let adminToken: string;
  let projectId: string;
  let otherProjectId: string;
  let subjects = 0;

  /** Due at once, as every new one is. */
  const create = async (project_id: string): Promise<string> => {
    subjects += 1;
    const id = String(decodeJwtClaims(adminToken).publicId);
    const person = { type: 'user', id };
    const { status, body } = await authenticatedTestClient(adminToken)
      .post('/api/v1/supervisions')
      .send({
        project_id,
        kind: { key: 'restock', version: 1 },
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
    for (const project_id of [projectId, otherProjectId]) {
      const content = conformanceKind('restock');
      const { status } = await authenticatedTestClient(adminToken)
        .post('/api/v1/supervision-kinds')
        .send({ project_id, content });
      expect(status).toBe(201);
    }
  }, 60_000);

  afterEach(closeSupervisions);

  test('leaves half of the connections to the requests', async () => {
    const pool = jest.replaceProperty(db.sequelize.options, 'pool', { max: 4 });
    const ids = [
      await create(projectId),
      await create(projectId),
      await create(projectId),
    ];
    try {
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
      pool.restore();
    }
    await pollFor({
      read: () => {
        return db.SupervisionRecord.count();
      },
      pick: (count) => {
        return count === 3 || undefined;
      },
    });
  });

  test('passes over one that is deleted before its turn', async () => {
    const out = jest.spyOn(console, 'log').mockReturnValue();
    const err = jest.spyOn(console, 'error').mockReturnValue();
    process.env.SUPERVISION_CLOCK_WORKERS = '1';
    try {
      await whileHeld([await create(projectId)], async () => {
        expect(await wakeDueSupervisions()).toBe(1);
        await create(otherProjectId);
        expect(await wakeDueSupervisions()).toBe(1);
        const { status } = await authenticatedTestClient(adminToken).delete(
          `/api/v1/projects/${otherProjectId}?force=true`
        );
        expect(status).toBe(204);
      });

      let minutes = 0;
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
