import type { JsonObject, SupervisionRecord } from '@naturali/control';
import { Client } from 'pg';
import { db } from 'src/db';
import type { Transaction } from 'src/lib/dbTransaction';
import { writeInProject } from 'src/lib/projectHold';
import {
  startSupervisionClock,
  stopSupervisionClock,
  wakeDueSupervisions,
} from 'src/lib/supervisionClock';
import { claimDue, findDue, settleStreams } from 'src/lib/supervisionDue';
import type { Response } from 'supertest';

import {
  createScopedPrincipal,
  setupProjectWithUsers,
} from '../../fixtures/bootstrap';
import { decodeJwtClaims } from '../../fixtures/jwtClaims';
import {
  holdsThroughout,
  pollFor,
  SETTLE_WINDOW_MS,
} from '../../fixtures/poll';
import { silentConnections } from '../../fixtures/silentConnections';
import {
  closeSupervisions,
  conformanceKind,
  createServiceKey,
  makeDue,
  restockConfig,
  setBehind,
  wake,
} from '../../fixtures/supervisions';
import { authenticatedTestClient } from '../../testClient';

/**
 * The clock, driven as its scheduler ticks. `wake` is one attempt that a round
 * dispatches; a second beside it stands for another replica.
 */

const ACTIONS = [
  'projects:PauseProject',
  'supervisions:PublishSupervisionKind',
  'supervisions:CreateSupervision',
  'supervisions:GetSupervision',
  'supervisions:SubmitSupervisionEvent',
  'supervisions:ListSupervisionRecords',
  'supervisions:AuditSupervision',
  'supervisions:CreateActionStop',
  'supervisions:ReleaseActionStop',
  'observations:CreateObservation',
];

/** What an actor says at any time changes nothing it remembers. */
const NOTE = { type: 'settle', input: { outcome: 'done', note: 'x' } };

/** Who waits for a lock. */
const WAITERS = `SELECT pid FROM pg_stat_activity
  WHERE datname = current_database() AND wait_event_type = 'Lock'`;

let seq = 0;

type Person = { token: string; id: string; projectId: string };
type Answer = Pick<Response, 'body' | 'status'>;

describe('the clock of supervisions', () => {
  let projectId: string;
  let person: Person;
  let neighbour: Person;
  let meterKey: { key: string };

  const post = async (
    path: string,
    body: object,
    token = person.token
  ): Promise<Answer> => {
    return authenticatedTestClient(token).post(`/api/v1${path}`).send(body);
  };

  const done = async (answer: Promise<Answer>) => {
    const { status, body } = await answer;
    expect({ status, error: body.error }).toEqual({
      status: expect.any(Number),
    });
    return body;
  };

  const get = async (path: string) => {
    return done(authenticatedTestClient(person.token).get(`/api/v1${path}`));
  };

  const read = (id: string) => {
    return get(`/supervisions/${id}`);
  };

  const recordsOf = async (id: string): Promise<SupervisionRecord[]> => {
    const { data } = await get(`/supervisions/${id}/records?limit=100`);
    return data.map(({ record }: { record: SupervisionRecord }) => {
      return record;
    });
  };

  /** Of each record, who or what caused it. */
  const causesOf = async (id: string) => {
    return (await recordsOf(id)).map(({ event }) => {
      return event.cause;
    });
  };

  const restock = async (
    config: object = {},
    owner = person
  ): Promise<{ id: string; subject: string }> => {
    seq += 1;
    return done(
      post(
        '/supervisions',
        {
          project_id: owner.projectId,
          kind: { key: 'restock', version: 1 },
          config: {
            ...restockConfig({
              subject: `clock:${seq}`,
              person: { type: 'user', id: owner.id },
            }),
            ...config,
          },
        },
        owner.token
      )
    );
  };

  const level = async (
    subject: string,
    qty: number,
    changes: object = {}
  ): Promise<{ id: string; stream_id: string; recorded_at: string }> => {
    const body = {
      project_id: projectId,
      subject,
      name: 'stock.level',
      value: { qty },
      observed_at: new Date().toISOString(),
      ...changes,
    };
    return done(post('/observations', body, meterKey.key));
  };

  const note = async (id: string) => {
    seq += 1;
    const { generation } = await read(id);
    return done(
      post(`/supervisions/${id}/events`, {
        event: { id: `note-${seq}`, ...NOTE },
        expected_generation: generation,
      })
    );
  };

  const rowOf = (id: string) => {
    return db.Supervision.findOne({
      where: { publicId: id },
      rejectOnEmpty: true,
    });
  };

  const dueOf = async (id: string) => {
    const due = await findDue({ limit: 10_000 });
    return due.find(({ public_id }) => {
      return public_id === id;
    });
  };

  const generationOf = async (id: string) => {
    return (await rowOf(id)).generation;
  };

  const untilDecided = (id: string, before = 0) => {
    return pollFor({
      read: () => {
        return generationOf(id);
      },
      pick: (generation) => {
        return generation > before || undefined;
      },
    });
  };

  const staysUndecided = (id: string) => {
    return holdsThroughout({
      read: () => {
        return generationOf(id);
      },
      check: (generation) => {
        expect(generation).toBe(0);
      },
    });
  };

  /** Rounds, until one finds nothing due. */
  const quiet = async () => {
    await pollFor({
      read: async () => {
        await wakeDueSupervisions();
        return findDue({ limit: 10_000 });
      },
      pick: ({ length }) => {
        return length === 0 || undefined;
      },
    });
  };

  /** Evaluated once, and with nothing left to do. */
  const atRest = async (config: object = {}, qty = 15) => {
    const supervision = await restock(config);
    await level(supervision.subject, qty);
    await wake(supervision.id);
    await quiet();
    return supervision;
  };

  /** Holds the row as an event being decided does. */
  const whileHeld = async <T>(id: string, during: () => Promise<T>) => {
    const row = await rowOf(id);
    return db.sequelize.transaction(async (transaction) => {
      await db.Supervision.findByPk(row.id, { lock: true, transaction });
      return during();
    });
  };

  const waiters = async (): Promise<number[]> => {
    const [rows] = await db.sequelize.query(WAITERS);
    return (rows as { pid: number }[]).map(({ pid }) => {
      return pid;
    });
  };

  const reaches = (count: number) => {
    return ({ length }: number[]) => {
      return length === count || undefined;
    };
  };

  const waiterPid = () => {
    return pollFor({
      read: waiters,
      pick: ([first]) => {
        return first;
      },
    });
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'supervisionclock',
      policyActions: ACTIONS,
      createOtherProject: true,
    });
    const { adminToken } = setup;
    const enter = async (project: string, username: string) => {
      const token = await createScopedPrincipal({
        adminToken,
        projectId: project,
        username,
        actions: ACTIONS,
      });
      const content = conformanceKind('restock');
      const body = { project_id: project, content };
      await done(post('/supervision-kinds', body, token));
      const id = String(decodeJwtClaims(token).publicId);
      return { token, id, projectId: project };
    };
    ({ projectId } = setup);
    person = await enter(projectId, 'supervisionclockana');
    neighbour = await enter(
      setup.otherProjectId as string,
      'supervisionclockbia'
    );
    meterKey = await createServiceKey({
      adminToken,
      projectId,
      service: 'meter',
    });
  }, 60_000);

  afterEach(closeSupervisions);

  describe('wakes', () => {
    test('a supervision just created, and then only what became due', async () => {
      const { id, subject } = await restock();
      await level(subject, 15);
      await quiet();
      const { generation } = await read(id);
      expect(generation).toBe(1);
      expect(await dueOf(id)).toBeUndefined();
      expect(await wake(id)).toBeNull();
      await quiet();
      expect((await read(id)).generation).toBe(generation);
    });

    test('for a reading, whose stream the record names', async () => {
      const { id, subject } = await atRest();
      const { stream_id } = await level(subject, 1);
      await quiet();
      expect(await read(id)).toMatchObject({ state: 'ordered' });
      expect(await causesOf(id)).toContainEqual({ streams: [stream_id] });
    });

    test('for a reading withdrawn', async () => {
      const { id, subject } = await atRest();
      const wrong = await level(subject, 14);
      await quiet();
      const { generation } = await read(id);
      await level(subject, 14, { value: undefined, withdraws: wrong.id });
      await quiet();
      expect((await read(id)).generation).toBeGreaterThan(generation);
    });

    test('for a deadline, with nothing new to read', async () => {
      const { id } = await atRest({ lead_time: 1 }, 1);
      await pollFor({
        read: async () => {
          await wakeDueSupervisions();
          return read(id);
        },
        pick: ({ state }) => {
          return state === 'review_overdue' || undefined;
        },
      });
      expect(await causesOf(id)).toContainEqual({ due: expect.any(String) });
    });

    test('what a stop held, once the last stop is released', async () => {
      const { id, subject } = await atRest();
      const [one, other] = [
        await done(
          post('/action-stops', { project_id: projectId, reason: 'a' })
        ),
        await done(
          post('/action-stops', { project_id: projectId, reason: 'b' })
        ),
      ];
      await level(subject, 1);
      await quiet();
      expect(await read(id)).toMatchObject({ status: 'HELD' });
      await done(post(`/action-stops/${one.id}/release`, {}));
      expect(await dueOf(id)).toBeUndefined();
      expect(await wake(id)).toBeNull();

      await done(post(`/action-stops/${other.id}/release`, {}));
      expect(await dueOf(id)).toMatchObject({
        most_late_ms: expect.any(Number),
      });
      await quiet();
      expect(await read(id)).toMatchObject({ state: 'ordered' });
      expect(await causesOf(id)).toContainEqual({ released: true });
    });
  });

  test('does not repeat what failed, and decides by the next reading', async () => {
    const { id, subject } = await atRest();
    await level(subject, 0, { value: 'not a count' });
    await quiet();
    const [failed] = (await recordsOf(id)).slice(-1);
    expect(failed.decision.status).toBe('CONTROL_INVALID');
    expect((await read(id)).next_wake_at).toBe(failed.decision.wake_at);
    expect(await dueOf(id)).toBeUndefined();

    await level(subject, 1);
    await quiet();
    expect(await read(id)).toMatchObject({ state: 'ordered' });
    expect(await get(`/supervisions/${id}/audit`)).toMatchObject({
      verified: true,
    });
  });

  test('keeps the deadline of an action when a reading fails', async () => {
    const { id, subject } = await atRest({ lead_time: 3 });
    await level(subject, 1);
    await quiet();
    await level(subject, 0, { value: 'not a count' });
    await quiet();
    expect(await read(id)).toMatchObject({
      state: 'ordered',
      status: 'CONTROL_INVALID',
      next_wake_at: expect.any(String),
    });
    await pollFor({
      read: async () => {
        await wakeDueSupervisions();
        return read(id);
      },
      pick: ({ state }) => {
        return state === 'review_overdue' || undefined;
      },
    });
  });

  describe('only the clock covers what is due', () => {
    test('an actor who read what is new does not', async () => {
      const { id, subject } = await atRest();
      await level(subject, 1);
      await note(id);
      const { seen = {} } = (await recordsOf(id)).at(-1) ?? {};
      expect(Object.values(seen)).toEqual([2]);
      expect(await dueOf(id)).toBeDefined();
      await quiet();
      expect(await read(id)).toMatchObject({ state: 'ordered' });
    });

    test('nor one who came after the deadline', async () => {
      const { id } = await atRest();
      await makeDue(id);
      await note(id);
      expect(await dueOf(id)).toBeDefined();
      expect((await wake(id))?.record.record.event.cause).toEqual({
        due: expect.any(String),
      });
    });
  });

  describe('loses nothing', () => {
    test('of what arrives while it waits for the lock', async () => {
      const { id, subject } = await atRest();
      await level(subject, 14);
      const { waking, last } = await whileHeld(id, async () => {
        const waking = wake(id);
        await waiterPid();
        return { waking, last: await level(subject, 1) };
      });
      const { seen, evaluated_at } = (await waking)!.record.record;
      expect(Object.values(seen)).toEqual([3]);
      expect(evaluated_at >= last.recorded_at).toBe(true);
    });

    test('of a wake that dies, or is claimed and never tried', async () => {
      const { id, subject } = await atRest();
      await level(subject, 1);
      const due = await dueOf(id);
      expect(await claimDue(due!)).toBe(true);
      await whileHeld(id, async () => {
        const waking = wake(id);
        const pid = await waiterPid();
        await db.sequelize.query('SELECT pg_terminate_backend(:pid)', {
          replacements: { pid },
        });
        await expect(waking).rejects.toThrow();
      });
      expect(await dueOf(id)).toBeDefined();
      await quiet();
      expect(await read(id)).toMatchObject({ state: 'ordered' });
    });

    test('of a reading in flight while the streams are settled', async () => {
      const { id, subject } = await atRest();
      const [stream] = Object.keys((await recordsOf(id))[0].seen);
      const where = { publicId: stream };
      await level(subject, 14);
      await wake(id);
      const last = await db.Observation.findOne({
        order: [['id', 'DESC']],
        rejectOnEmpty: true,
      });
      const {
        id: _id,
        publicId: _publicId,
        ...copied
      } = last.get({
        plain: true,
      });
      let isRecorded = false;
      let settling: Promise<void> | undefined;
      await db.sequelize.transaction(async (transaction) => {
        await db.Observation.create(
          { ...copied, streamSeq: 3, idempotencyKey: null, value: { qty: 1 } },
          { transaction }
        );
        await settleStreams();
        const held = await db.ObservationStream.findOne({ where });
        expect(held).toMatchObject({ lastSeq: 2, movedAt: expect.any(Date) });
        settling = (async () => {
          while (!isRecorded) await settleStreams();
        })();
        await waiterPid();
      });
      // It checked what was read, and finds another reading once it may write.
      isRecorded = true;
      await settling;
      expect(await db.ObservationStream.findOne({ where })).toMatchObject({
        lastSeq: 3,
        movedAt: expect.any(Date),
      });
      await quiet();
      expect(await read(id)).toMatchObject({ state: 'ordered' });
      await settleStreams();
      expect(await db.ObservationStream.findOne({ where })).toMatchObject({
        lastSeq: 3,
        movedAt: null,
      });
    });

    test('under readings, notes and rounds all at once', async () => {
      const all = await Promise.all(
        Array.from({ length: 5 }, () => {
          return atRest();
        })
      );
      await Promise.all(
        all.flatMap(({ id, subject }) => {
          return [
            (async () => {
              for (let qty = 11; qty < 19; qty += 1) await level(subject, qty);
              await level(subject, 1);
            })(),
            (async () => {
              for (let turn = 0; turn < 6; turn += 1) {
                await wakeDueSupervisions();
                await wake(id).catch(() => {
                  return null;
                });
              }
            })(),
          ];
        })
      );
      await quiet();
      for (const { id } of all) {
        expect(await read(id)).toMatchObject({ state: 'ordered' });
        expect(await get(`/supervisions/${id}/audit`)).toMatchObject({
          verified: true,
        });
      }
    });
  });

  describe('decides once', () => {
    test('whatever number of replicas wake it', async () => {
      const { id, subject } = await atRest();
      const { generation } = await read(id);
      await level(subject, 1);
      const answers = await Promise.all([wake(id), wake(id), wake(id)]);
      expect(answers.filter(Boolean)).toHaveLength(1);
      expect((await read(id)).generation).toBe(generation + 1);
    });

    test('and only one of them claims it', async () => {
      const { id, subject } = await atRest();
      await level(subject, 14);
      const due = (await dueOf(id))!;
      expect(due.most_late_ms).toBeGreaterThan(0);
      const claims = [await claimDue(due), await claimDue(due)];
      expect(claims).toEqual([true, false]);
      const again = (await dueOf(id))!;
      await whileHeld(id, async () => {
        expect(await claimDue(again)).toBe(false);
      });
    });
  });

  describe('goes on', () => {
    const lines = (spy: jest.SpyInstance) => {
      return spy.mock.calls.map(([line]) => {
        return JSON.parse(line);
      });
    };

    /** Dropped by its function, with CASCADE. */
    const refuseClaimsOf = (all: { id: string }[]) => {
      const ids = all.map(({ id }) => {
        return `'${id}'`;
      });
      return db.sequelize.query(`
        CREATE FUNCTION refuse_claim() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN RAISE EXCEPTION 'refused'; END $$;
        CREATE TRIGGER refuse_claim BEFORE UPDATE ON supervisions FOR EACH ROW
          WHEN (OLD.public_id IN (${ids})) EXECUTE FUNCTION refuse_claim()`);
    };

    let ahead = 0;

    /** Of a round that signals: over a minute after any other here. */
    const nextMinute = () => {
      ahead += 2;
      return { now: new Date(Date.now() + ahead * 60_000) };
    };

    test('and says so once a minute, with what it woke and what failed', async () => {
      const [{ id, subject }, sound] = [await atRest(), await atRest()];
      const before = await generationOf(sound.id);
      await level(subject, 14);
      await level(sound.subject, 14);
      await setBehind(
        "last_evaluated_at = now() + interval '1 day', next_wake_at = created_at",
        id
      );
      const out = jest.spyOn(console, 'log').mockReturnValue();
      const err = jest.spyOn(console, 'error').mockReturnValue();
      try {
        const first = nextMinute();
        await wakeDueSupervisions(first);
        await untilDecided(sound.id, before);
        await pollFor({
          read: () => {
            return err.mock.calls.length;
          },
          pick: (count) => {
            return count > 0 || undefined;
          },
        });
        expect(err.mock.calls[0][0]).toContain(id);
        const within = new Date(first.now.getTime() + 30_000);
        await wakeDueSupervisions({ now: within });
        expect(lines(out)).toHaveLength(1);
        await wakeDueSupervisions(nextMinute());
        expect(lines(out)[1]).toEqual({
          event: 'supervision_clock',
          woken: 1,
          failed: expect.any(Number),
          slowest_ms: expect.any(Number),
          waiting: expect.any(Number),
          due: expect.any(Number),
          most_late_ms: expect.any(Number),
        });
        expect(lines(out)[1].failed).toBeGreaterThan(0);
        expect(lines(out)[1].slowest_ms).toBeGreaterThan(0);
        expect(lines(out)[1].slowest_ms).toBeLessThan(performance.now());
        expect(lines(out)[1].most_late_ms).toBeGreaterThan(0);
      } finally {
        out.mockRestore();
        err.mockRestore();
        await setBehind('last_evaluated_at = created_at', id);
      }
      await quiet();
    });

    test('round after round, unless it is disabled', async () => {
      const { id } = await restock();
      const out = jest.spyOn(console, 'log').mockReturnValue();
      process.env.SUPERVISION_CLOCK_DISABLED = 'true';
      try {
        startSupervisionClock({ intervalMs: 5 });
        expect(lines(out)).toEqual([
          { event: 'supervision_clock', disabled: true },
        ]);
        await staysUndecided(id);
        delete process.env.SUPERVISION_CLOCK_DISABLED;
        startSupervisionClock({ intervalMs: 5 });
        await untilDecided(id);
        // The round that decided the first had already searched.
        await untilDecided((await restock()).id);
      } finally {
        delete process.env.SUPERVISION_CLOCK_DISABLED;
        stopSupervisionClock();
        out.mockRestore();
      }
    });

    test('one search at a time, or past one without an answer, until stopped', async () => {
      const read = waiters;
      await db.sequelize.transaction(async (transaction) => {
        await db.sequelize.query('LOCK TABLE observation_streams', {
          transaction,
        });
        startSupervisionClock({ intervalMs: 5 });
        try {
          await pollFor({ read, pick: reaches(1) });
          await holdsThroughout({
            read,
            check: ({ length }) => {
              expect(length).toBeLessThanOrEqual(1);
            },
          });
          // One without an answer for a minute is given up, and one replaces it.
          const later = performance.now() + 60_000;
          const clock = jest.spyOn(performance, 'now').mockReturnValue(later);
          try {
            await pollFor({ read, pick: reaches(2) });
            await holdsThroughout({
              read,
              check: ({ length }) => {
                expect(length).toBeLessThanOrEqual(2);
              },
            });
          } finally {
            clock.mockRestore();
          }
        } finally {
          stopSupervisionClock();
        }
      });
      await pollFor({ read, pick: reaches(0) });
      await staysUndecided((await restock()).id);
    });

    test('naming a few of the many that fail', async () => {
      const all = await Promise.all(
        Array.from({ length: 12 }, () => {
          return atRest();
        })
      );
      const out = jest.spyOn(console, 'log').mockReturnValue();
      const err = jest.spyOn(console, 'error').mockReturnValue();
      const first = nextMinute();
      await wakeDueSupervisions(first);
      await refuseClaimsOf(all);
      try {
        for (const { subject } of all) await level(subject, 14);
        await wakeDueSupervisions(first);
        await wakeDueSupervisions(nextMinute());
        expect(err).toHaveBeenCalledTimes(20);
        expect(lines(out).at(-1).failed).toBe(12);
      } finally {
        await db.sequelize.query('DROP FUNCTION refuse_claim CASCADE');
        // The next line starts the count again.
        await wakeDueSupervisions(nextMinute());
        out.mockRestore();
        err.mockRestore();
      }
    });

    test('past one that cannot be claimed', async () => {
      const [broken, sound] = [await atRest(), await atRest()];
      await refuseClaimsOf([broken]);
      const err = jest.spyOn(console, 'error').mockReturnValue();
      const generation = await generationOf(sound.id);
      try {
        for (const { subject } of [broken, sound]) await level(subject, 14);
        await wakeDueSupervisions();
        await untilDecided(sound.id, generation);
        expect(err.mock.calls[0][0]).toContain(broken.id);
      } finally {
        err.mockRestore();
        await db.sequelize.query('DROP FUNCTION refuse_claim CASCADE');
      }
    });

    test('counting all that is due, and the latest of them', async () => {
      const [early, late] = [await atRest(), await atRest()];
      await setBehind('next_wake_at = now()', early.id);
      await setBehind(
        "next_wake_at = now() - interval '1 hour', wake_attempted_at = now()",
        late.id
      );
      const [first, ...rest] = await findDue({ limit: 1 });
      expect(rest).toEqual([]);
      expect(first.public_id).not.toBe(late.id);
      expect(first).toMatchObject({ due: 2 });
      expect(first.most_late_ms).toBeGreaterThanOrEqual(3_600_000);
    });

    test('and says only why when the database does not answer', async () => {
      const out = jest.spyOn(console, 'log').mockReturnValue();
      const err = jest.spyOn(console, 'error').mockReturnValue();
      const query = jest
        .spyOn(db.sequelize, 'query')
        .mockRejectedValue(new Error('gone'));
      try {
        const round = nextMinute();
        expect(await wakeDueSupervisions(round)).toBe(0);
        expect(out).not.toHaveBeenCalled();
        expect(err.mock.calls[0][0]).toContain('the search failed');
        // The same round has a line to say once the database answers.
        query.mockRestore();
        await wakeDueSupervisions(round);
        expect(lines(out)).toHaveLength(1);
      } finally {
        query.mockRestore();
        out.mockRestore();
        err.mockRestore();
      }
    });

    test('with no more at once than it is given, in all and by project', async () => {
      const all = await Promise.all(
        Array.from({ length: 6 }, () => {
          return atRest();
        })
      );
      const { host, port, username, password, database } = db.sequelize.config;
      // Beside the pool: the wakes may take every connection of it.
      const outside = new Client({
        host: host ?? undefined,
        port: Number(port),
        user: username,
        password: password ?? undefined,
        database,
      });
      await outside.connect();
      const read = async () => {
        const { rows } = await outside.query(WAITERS);
        return rows.map(({ pid }) => {
          return pid;
        });
      };
      try {
        for (const [workers, expected] of [
          ['1', 1],
          ['50', 4],
        ] as const) {
          process.env.SUPERVISION_CLOCK_WORKERS = workers;
          for (const { subject } of all) await level(subject, 14);
          await outside.query('BEGIN');
          // What stops a wake and not a claim.
          await outside.query(
            'SELECT FROM supervisions WHERE public_id = ANY($1) FOR KEY SHARE',
            [
              all.map(({ id }) => {
                return id;
              }),
            ]
          );
          expect(await wakeDueSupervisions()).toBeGreaterThanOrEqual(6);
          await pollFor({ read, pick: reaches(expected) });
          await holdsThroughout({
            read,
            check: ({ length }) => {
              expect(length).toBeLessThanOrEqual(expected);
            },
          });
          await outside.query('COMMIT');
          await quiet();
        }
      } finally {
        await outside.end();
        delete process.env.SUPERVISION_CLOCK_WORKERS;
      }
    });

    test('taking turns between projects, with a single worker', async () => {
      const all = await Promise.all(
        Array.from({ length: 6 }, () => {
          return atRest();
        })
      );
      for (const { subject } of all) await level(subject, 14);
      process.env.SUPERVISION_CLOCK_WORKERS = '1';
      const out = await db.sequelize.transaction();
      try {
        await db.sequelize.query(
          'SELECT FROM supervisions WHERE public_id IN (:ids) FOR KEY SHARE',
          {
            replacements: {
              ids: all.map(({ id }) => {
                return id;
              }),
            },
            transaction: out,
          }
        );
        await wakeDueSupervisions();
        const { id } = await restock({}, neighbour);
        await wakeDueSupervisions();
        await untilDecided(id);
        // The others are still in line, each a second behind the last.
        expect(await waiterPid()).toEqual(expect.any(Number));
      } finally {
        await out.commit();
        delete process.env.SUPERVISION_CLOCK_WORKERS;
      }
    });

    test('with a project whose neighbour has much to do', async () => {
      for (let turn = 0; turn < 3; turn += 1) await restock();
      const { id } = await restock({}, neighbour);
      const next = await findDue({ limit: 2 });
      expect(next).toContainEqual(expect.objectContaining({ public_id: id }));
    });

    test('past as many streams as a record says it saw', async () => {
      const { id, subject } = await atRest();
      const { projectId: project } = await rowOf(id);
      await db.sequelize.query(
        `WITH streams AS (
           INSERT INTO observation_streams
             (public_id, project_id, observer_identity, subject, name)
           SELECT 'obs_str_clock' || n, :project, 'other' || n, :subject,
                  'stock.level'
             FROM generate_series(1, 2048) n
           RETURNING id, observer_identity
         )
         INSERT INTO observations
           (public_id, project_id, stream_id, stream_seq, value, value_salt,
            value_commitment, observed_at, recorded_at, observer_type,
            observer_id, observer_kind, observer_identity, observer_salt,
            observer_commitment, request_digest)
         SELECT 'obs_clock' || id, :project, id, 1, '1', 's', 'c', now(), now(),
                'service', 'other', 'service', observer_identity, 's', 'c', 'd'
           FROM streams`,
        { replacements: { project, subject } }
      );
      expect(await dueOf(id)).toBeDefined();
      await quiet();
      const { seenByClock } = await rowOf(id);
      expect(Object.keys(seenByClock as object)).toHaveLength(2048);
      expect((await causesOf(id)).at(-1)).toHaveProperty('streams.length', 16);
      await level(subject, 1);
      await quiet();
      expect(await read(id)).toMatchObject({ state: 'ordered' });
    });
  });

  test('during a write the database gives up a client that is gone', async () => {
    const limits = async (transaction?: Transaction) => {
      const [rows] = await db.sequelize.query(
        `SELECT current_setting('tcp_keepalives_idle')::int AS idle,
                current_setting('tcp_keepalives_interval')::int AS interval,
                current_setting('tcp_user_timeout') AS given_up
           FROM pg_sleep(0.1)`,
        { transaction }
      );
      return rows[0];
    };
    const project = { projectId: 1, projectPublicId: projectId };
    /** Each on a connection of its own, for none has ended yet. */
    const ofThePool = () => {
      const { max = 5 } = db.sequelize.options.pool ?? {};
      return Promise.all(
        Array.from({ length: max }, () => {
          return limits();
        })
      );
    };
    const asDefault = await ofThePool();
    expect(await writeInProject({ ...project, write: limits })).toEqual({
      idle: 30,
      interval: 10,
      given_up: '60000',
    });
    expect(await ofThePool()).toEqual(asDefault);
  });

  describe('a connection that ends in silence', () => {
    let connections: Awaited<ReturnType<typeof silentConnections>>;
    /** Who writes on it hears nothing until it closes. */
    let unanswered: Promise<unknown> | undefined;

    /** Of other connections, whatever they do. */
    const transactions = async (): Promise<number> => {
      const [rows] = await db.sequelize.query(
        `SELECT pid FROM pg_stat_activity WHERE datname = current_database()
            AND backend_type = 'client backend' AND pid <> pg_backend_pid()
            AND xact_start IS NOT NULL`
      );
      return rows.length;
    };

    /** How a decision begins. */
    const LOCK = 'SELECT id FROM supervisions WHERE id =';

    beforeEach(async () => {
      connections = await silentConnections();
    });

    afterEach(async () => {
      await connections.close();
      await unanswered;
    });

    test('is given up, and what was due is decided', async () => {
      const all = [await atRest(), await atRest()];
      for (const { subject } of all) await level(subject, 1);
      const err = jest.spyOn(console, 'error').mockReturnValue();
      jest.useFakeTimers({ advanceTimers: true });
      try {
        const silent = connections.silenceNext(LOCK);
        await wakeDueSupervisions();
        await silent;
        jest.advanceTimersByTime(60_000);
        await quiet();
        expect(err).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(err.mock.calls[0])).toContain(
          'timed out after 60000ms'
        );
      } finally {
        jest.useRealTimers();
        err.mockRestore();
      }
      for (const { id } of all) {
        expect(await read(id)).toMatchObject({ state: 'ordered' });
      }
    });

    const stop = () => {
      return post('/action-stops', { project_id: projectId, reason: 'x' });
    };

    test.each<[string, () => Promise<unknown>]>([
      [
        'INSERT INTO "supervision_records"',
        async () => {
          return note((await atRest()).id);
        },
      ],
      [
        'INSERT INTO "observations"',
        () => {
          return level('clock:silent', 1);
        },
      ],
      ['INSERT INTO "supervisions"', restock],
      [
        'INSERT INTO "supervision_kind_versions"',
        () => {
          const content = { ...conformanceKind('restock'), version: 2 };
          return done(
            post('/supervision-kinds', { project_id: projectId, content })
          );
        },
      ],
      ['INSERT INTO "action_stops"', stop],
      [
        'UPDATE "projects"',
        () => {
          return post(`/projects/${projectId}/pause`, {});
        },
      ],
    ])('holds no lock after it wrote %s', async (statement, write) => {
      const silent = connections.silenceNext(statement);
      unanswered = write().catch(() => {
        return null;
      });
      await silent;
      await pollFor({
        read: transactions,
        pick: (count) => {
          return count === 0 || undefined;
        },
      });
      const { id } = await done(stop());
      await done(post(`/action-stops/${id}/release`, {}));
    });
  });

  test('a history disturbed ends as the same one undisturbed', async () => {
    type Disturb = (id: string) => Promise<unknown>;
    const run = async (disturb: Disturb, isWhole = true) => {
      const { id, subject } = await restock({ lead_time: 5 });
      const step = async (qty: number, changes: object = {}) => {
        await level(subject, qty, changes);
        await disturb(id);
        await quiet();
      };
      await step(15);
      await step(1);
      if (isWhole) await step(4);
      await step(12);
      await step(2);
      await pollFor({
        read: async () => {
          await quiet();
          return read(id);
        },
        pick: ({ state }) => {
          return state === 'review_overdue' || undefined;
        },
      });
      const { data } = await get(`/supervisions/${id}/records?limit=100`);
      const { state, open_action } = await read(id);
      return {
        state,
        isOpen: open_action !== null,
        actions: data.flatMap(({ action }: { action: JsonObject | null }) => {
          return action ? [action] : [];
        }),
      };
    };
    const undisturbed = await run(async () => {
      return null;
    });
    expect(undisturbed).toMatchObject({
      state: 'review_overdue',
      actions: [{ order_up_to: 20 }, { order_up_to: 20 }],
    });

    const claimedOnly: Disturb = async (id) => {
      const due = await dueOf(id);
      return due && claimDue(due);
    };
    const repeated: Disturb = (id) => {
      return Promise.all([wake(id), wake(id), note(id)]).catch(() => {
        return null;
      });
    };
    const late: Disturb = () => {
      return new Promise((resolve) => {
        setTimeout(resolve, SETTLE_WINDOW_MS);
      });
    };
    const ends = await Promise.all([
      run(claimedOnly),
      run(repeated, false),
      run(late),
    ]);
    expect(ends).toEqual([undisturbed, undisturbed, undisturbed]);
  });
});
