import { db } from 'src/db';
import { tryShareForTransaction } from 'src/lib/advisoryLocks';
import { eraseInProject, eraseSupervision } from 'src/lib/supervisionErasure';
import { loadSupervision } from 'src/lib/supervisions';

import { pollFor } from '../../fixtures/poll';
import {
  setupSupervisedProject,
  tablesWith,
} from '../../fixtures/supervisionContent';

/** Each runs on the database, with nothing of the engine replaced. */

const ACTIVE = { status: 409, code: 'LEGAL_HOLD_ACTIVE' };
const GONE = { status: 404, code: 'RESOURCE_NOT_FOUND' };
const OK = { status: 200, code: undefined };
const ROUNDS = 8;

type World = Awaited<ReturnType<typeof setupSupervisedProject>>;

/** Until so many sessions of this database wait for a lock. */
const waiting = (count: number) => {
  return pollFor({
    read: async () => {
      const [rows] = await db.sequelize.query(
        `SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`
      );
      return rows.length;
    },
    pick: (found) => {
      return found >= count || undefined;
    },
  });
};

/** Runs `during` while another session holds what `lock` takes. */
const beside = <T>(args: {
  lock: string;
  id: string;
  during: () => Promise<T>;
}): Promise<T> => {
  const { lock, id, during } = args;
  return db.sequelize.transaction(async (transaction) => {
    await db.sequelize.query(lock, { replacements: { id }, transaction });
    return during();
  });
};

const ofWorld = (world: World) => {
  const { projectId, call, refusal } = world;
  return {
    erase: (id: string) => {
      return refusal(call('delete', `/supervisions/${id}/content`));
    },
    purge: (subject: string) => {
      const body = { project_id: projectId, subject };
      return refusal(call('post', '/supervision-purges', body));
    },
    hold: () => {
      const body = { project_id: projectId, reason: 'a lawsuit' };
      return call('post', '/legal-holds', body).then(
        ({ status, body: made }) => {
          return { status, id: made.id as string };
        }
      );
    },
    release: (id: string) => {
      return world.done(call('post', `/legal-holds/${id}/release`));
    },
    remove: () => {
      const query = { force: true };
      return refusal(call('delete', `/projects/${projectId}`, query));
    },
  };
};

describe('an erasure at once with another request', () => {
  let world: World;
  let act: ReturnType<typeof ofWorld>;

  beforeAll(async () => {
    world = await setupSupervisedProject('purgeraces');
    act = ofWorld(world);
  }, 60_000);

  test('a hold is made only once the erasure before it ends', async () => {
    const id = await world.closed('race:held');
    const { erased, held } = await beside({
      lock: 'SELECT 1 FROM supervisions WHERE public_id = :id FOR UPDATE',
      id,
      during: async () => {
        const erasing = act.erase(id);
        await waiting(1);
        const holding = act.hold();
        await waiting(2);
        expect(await db.LegalHold.count()).toBe(0);
        return { erased: erasing, held: holding };
      },
    }).then(async (both) => {
      return { erased: await both.erased, held: await both.held };
    });
    expect(erased).toEqual(OK);
    expect(held.status).toBe(201);
    await act.release(held.id);
  });

  test('an audit that an erasure overtakes finds nothing changed', async () => {
    const id = await world.closed('race:audited');
    const supervision = await loadSupervision(id);
    const { projectId, project } = supervision;
    const audited = await eraseInProject({
      projectId,
      projectPublicId: project.publicId,
      principal: {
        principalType: 'user',
        principalId: 'usr_race',
        actsFor: null,
      },
      erase: async (erasing) => {
        const { transaction } = erasing;
        // The audit has read the supervision, and waits for its records.
        await db.sequelize.query('LOCK TABLE supervision_records', {
          transaction,
        });
        const auditing = Promise.resolve(
          world.call('get', `/supervisions/${id}/audit`)
        );
        await waiting(1);
        await eraseSupervision({ ...erasing, row: supervision });
        return { auditing };
      },
    });
    expect((await audited.auditing).body).toMatchObject({
      verified: false,
      diverged: null,
      // It had read the config, and none of the records.
      unverifiable: [1, 2],
    });
  });

  test('a hold and a purge sent at once erase all or nothing', async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const subject = `race:hold:${round}.`;
      await world.closed(subject, subject);
      await world.observe(subject);
      const [held, purged] = await Promise.all([
        act.hold(),
        act.purge(subject),
      ]);
      expect(held.status).toBe(201);
      expect([OK, ACTIVE]).toContainEqual(purged);
      expect((await tablesWith(subject)).length).toBe(
        purged.status === 200 ? 0 : 4
      );
      await act.release(held.id);
    }
  });

  test('a decision and a purge sent at once leave nothing in clear', async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const subject = `race:decision:${round}.`;
      const { id } = await world.open(subject);
      await world.done(world.propose(id, subject));
      const close = () => {
        return world.refusal(world.send(id, { type: 'close' }, 1));
      };
      const [, purged] = await Promise.all([close(), act.purge(subject)]);
      if (purged.status !== 200) {
        expect(purged.code).toBe('SUPERVISION_OPEN');
        await close();
        expect(await act.purge(subject)).toEqual(OK);
      }
      expect(await tablesWith(subject)).toEqual([]);
    }
  });

  test('a reading sent at once is erased, or begins a stream', async () => {
    const subject = 'race:reading.';
    for (let round = 0; round < ROUNDS; round += 1) {
      await world.observe(subject);
      const reading = () => {
        const body = world.observation(subject);
        return world.call('post', '/observations', body, world.meter.key);
      };
      const [purged, ...read] = await Promise.all([
        act.purge(subject),
        reading(),
        reading(),
        reading(),
      ]);
      expect(purged).toEqual(OK);
      for (const { status } of read) expect(status).toBeLessThan(500);
    }
    const [mixed] = await db.sequelize.query(
      `SELECT reading.id FROM observations reading
         JOIN observation_streams stream ON stream.id = reading.stream_id
        WHERE (stream.subject LIKE 'erased:%')
           <> (reading.content_redacted_at IS NOT NULL)`
    );
    expect(mixed).toEqual([]);
    expect(await act.purge(subject)).toEqual(OK);
    expect(await tablesWith(subject)).toEqual([]);
  });

  test('a reading waits for the purge under way, and begins a stream', async () => {
    const subject = 'race:waits.';
    const first = await world.observe(subject);
    const { stream_id } = first;
    const purging = await beside({
      lock: `SELECT 1 FROM observations WHERE public_id = :id FOR UPDATE`,
      id: first.id,
      during: async () => {
        const purge = act.purge(subject);
        await waiting(1);
        const { status, body } = await world.call(
          'post',
          '/observations',
          world.observation(subject),
          world.meter.key
        );
        expect({ status, code: body.error?.code }).toMatchObject({
          code: 'OBSERVATION_BUSY',
        });
        return { purge };
      },
    });
    expect(await purging.purge).toEqual(OK);
    const next = await world.observe(subject);
    expect(next.stream_id).not.toBe(stream_id);
  });

  test('a reading that outwaits the purge finds nothing it erased', async () => {
    const subject = 'race:outwaits.';
    const first = await world.observe(subject);
    const { purge, reading } = await beside({
      lock: `SELECT 1 FROM observations WHERE public_id = :id FOR UPDATE`,
      id: first.id,
      during: async () => {
        const purging = act.purge(subject);
        await waiting(1);
        const body = world.observation(subject);
        // Resolved, or it is not sent until somebody awaits it.
        const sent = Promise.resolve(
          world.call('post', '/observations', body, world.meter.key)
        );
        await waiting(2);
        return { purge: purging, reading: sent };
      },
    });
    expect(await purge).toEqual(OK);
    // On a slow machine it may give up before the purge ends.
    const { status, body } = await reading;
    expect(status).toBeLessThan(500);
    expect(body.stream_id).not.toBe(first.stream_id);
  });

  test('nobody decides by what is being erased, not one opened meanwhile', async () => {
    const subject = 'race:opened.';
    const { id: reading } = await world.observe(subject);
    const { purge, opened } = await beside({
      lock: 'SELECT 1 FROM observations WHERE public_id = :id FOR UPDATE',
      id: reading,
      during: async () => {
        const purging = act.purge(subject);
        await waiting(1);
        const { id } = await world.open(subject);
        expect(await world.refusal(world.propose(id))).toMatchObject({
          code: 'SUPERVISION_BUSY',
        });
        return { purge: purging, opened: id };
      },
    });
    expect(await purge).toEqual(OK);
    expect(await world.refusal(world.propose(opened))).toEqual(OK);
  });

  test('purges of one subject sent at once erase it once', async () => {
    const subject = 'race:twice.';
    await world.closed(subject);
    const answers = await Promise.all(
      Array.from({ length: 4 }, () => {
        const body = { project_id: world.projectId, subject };
        return world.done(world.call('post', '/supervision-purges', body));
      })
    );
    const counts = answers.map(({ supervisions }) => {
      return supervisions;
    });
    expect(counts.sort()).toEqual([0, 0, 0, 1]);
  });
});

describe('the deletion of a project at once with another request', () => {
  let round = 0;

  const fresh = async () => {
    round += 1;
    const world = await setupSupervisedProject(`purgedeleted${round}`);
    return { world, act: ofWorld(world) };
  };

  test('and a purge: the project goes, and neither fails', async () => {
    const { world, act } = await fresh();
    await world.closed('gone');
    await world.observe('gone');
    const [removed, purged] = await Promise.all([
      act.remove(),
      act.purge('gone'),
    ]);
    expect(removed).toEqual({ status: 204, code: undefined });
    expect([OK, GONE]).toContainEqual(purged);
  }, 60_000);

  test('and a hold: one of the two is refused', async () => {
    const { world, act } = await fresh();
    await world.closed('gone');
    const [removed, held] = await Promise.all([act.remove(), act.hold()]);
    expect([
      [204, 404],
      [409, 201],
    ]).toContainEqual([removed.status, held.status]);
  }, 60_000);

  test('a hold committed after the first look still keeps it', async () => {
    const { world, act } = await fresh();
    const id = await world.closed('kept');
    const { projectId } = await db.Supervision.findOne({
      where: { publicId: id },
      rejectOnEmpty: true,
    });
    const { removing } = await db.sequelize.transaction(async (transaction) => {
      await tryShareForTransaction({
        sequelize: db.sequelize,
        transaction,
        namespace: 'projectDeletion',
        id: projectId,
      });
      const removal = act.remove();
      await waiting(1);
      await db.LegalHold.create(
        { projectId, reason: 'x', createdBy: {}, createdAt: new Date() },
        { transaction }
      );
      return { removing: removal };
    });
    expect(await removing).toEqual(ACTIVE);
    const { status } = await world.call('get', `/supervisions/${id}`);
    expect(status).toBe(200);
  }, 60_000);
});
