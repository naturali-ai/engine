import { db } from 'src/db';
import { lockActions } from 'src/lib/projectHold';
import { wakeDueSupervisions } from 'src/lib/supervisionClock';
import { findDue } from 'src/lib/supervisionDue';
import { readStop } from 'src/lib/supervisionHolds';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { captureEvents } from '../../fixtures/eventCapture';
import { decodeJwtClaims } from '../../fixtures/jwtClaims';
import { pollFor } from '../../fixtures/poll';
import {
  closeSupervisions,
  conformanceKind,
  createServiceKey,
  makeDue,
  restockConfig,
  wake,
} from '../../fixtures/supervisions';
import { authenticatedTestClient } from '../../testClient';

const LOW = 1;
const ENOUGH = 15;

let seq = 0;

describe('what holds the actions of a project', () => {
  let adminToken: string;
  let projectId: string;
  let projectRow: number;
  let meterKey: string;
  let userToken: string;

  /** A test that fails early leaves none behind to end the process. */
  const unanswered: Promise<unknown>[] = [];

  const post = async (path: string, body: object = {}, token = adminToken) => {
    const answer = await authenticatedTestClient(token)
      .post(`/api/v1${path}`)
      .send(body);
    expect(answer.body.error).toBeUndefined();
    return answer.body;
  };

  const get = async (path: string) => {
    const { body } = await authenticatedTestClient(adminToken).get(
      `/api/v1${path}`
    );
    expect(body.error).toBeUndefined();
    return body;
  };

  const read = (id: string) => {
    return get(`/supervisions/${id}`);
  };

  const lastOf = async (id: string) => {
    const { data } = await get(`/supervisions/${id}/records?limit=100`);
    return data.at(-1).record;
  };

  const level = async (subject: string, qty: number) => {
    const observed_at = new Date().toISOString();
    const reading = { subject, name: 'stock.level', value: { qty } };
    const body = { project_id: projectId, observed_at, ...reading };
    return post('/observations', body, meterKey);
  };

  /** A supervision that already decided once, by `qty`. */
  const restock = async (qty: number) => {
    seq += 1;
    const id = String(decodeJwtClaims(adminToken).publicId);
    const { id: supervision, subject } = await post('/supervisions', {
      project_id: projectId,
      kind: { key: 'restock', version: 1 },
      config: restockConfig({
        subject: `held:${seq}`,
        person: { type: 'user', id },
      }),
    });
    await level(subject, qty);
    await wake(supervision);
    return { id: supervision, subject };
  };

  const quiet = async () => {
    await pollFor({
      read: async () => {
        await wakeDueSupervisions();
        return findDue({ limit: 1000 });
      },
      pick: ({ length }) => {
        return length === 0 || undefined;
      },
    });
  };

  const waiters = async () => {
    const [rows] = await db.sequelize.query(
      `SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`
    );
    return rows;
  };

  const pause = () => {
    const pausing = post(`/projects/${projectId}/pause`, { reason: 'anomaly' });
    unanswered.push(pausing);
    return pausing;
  };

  const resume = () => {
    return post(`/projects/${projectId}/resume`);
  };

  const stop = (key?: string) => {
    const stopping = post('/action-stops', {
      project_id: projectId,
      reason: 'x',
      ...(key && { idempotency_key: key }),
    });
    unanswered.push(stopping);
    return stopping;
  };

  const release = ({ id }: { id: string }) => {
    return post(`/action-stops/${id}/release`);
  };

  /** The stop just made, whether or not it answered. */
  const activeStop = () => {
    return pollFor<
      { data: { id: string; released_at: string | null }[] },
      { id: string }
    >({
      read: () => {
        return get(`/action-stops?project_id=${projectId}`);
      },
      pick: ({ data: [last] }) => {
        return last?.released_at === null ? last : undefined;
      },
    });
  };

  const pendingOf = async (id: string) => {
    return (await read(id)).pending_action;
  };

  const untilNotPending = (id: string) => {
    return pollFor({
      read: () => {
        return pendingOf(id);
      },
      pick: (pending) => {
        return pending === null || undefined;
      },
    });
  };

  const untilWaiting = (count: number) => {
    return pollFor({
      read: waiters,
      pick: ({ length }) => {
        return length === count || undefined;
      },
    });
  };

  /** A change that one approval, of a person, turns into an action. */
  const proposed = async () => {
    seq += 1;
    const personOf = (token: string) => {
      return [{ type: 'user', id: String(decodeJwtClaims(token).publicId) }];
    };
    const service = (id: string) => {
      return [{ type: 'service', id }];
    };
    const { id } = await post(
      '/supervisions',
      {
        project_id: projectId,
        kind: { key: 'four-eyes', version: 1 },
        config: {
          subject: `change:${seq}`,
          n: 1,
          ttl: 3600,
          confirm_within: 3600,
          roles: {
            proposer: personOf(userToken),
            approver: personOf(adminToken),
            executor: service('merger'),
            meter: service('meter'),
            provisioner: personOf(userToken),
          },
        },
      },
      userToken
    );
    const proposal = { id: 'p', type: 'propose', input: { change: 'one' } };
    await post(
      `/supervisions/${id}/events`,
      { event: proposal, expected_generation: 0 },
      userToken
    );
    const approval = { type: 'approve', input: { proposal: 1 } };
    const preview = () => {
      return post(`/supervisions/${id}/preview`, { event: approval });
    };
    const approve = async (eventId: string) => {
      const sent = {
        event: { ...approval, id: eventId },
        expected_generation: 1,
      };
      return (await post(`/supervisions/${id}/events`, sent)).record;
    };
    return { id, preview, approve };
  };

  /** Runs `during` while a decision that read no stop cannot write its action. */
  const whileActing = async (during: () => Promise<void>) => {
    const { id, approve } = await proposed();
    let deciding: ReturnType<typeof approve> | undefined;
    await db.sequelize.transaction(async (transaction) => {
      await db.sequelize.query('LOCK TABLE supervision_records IN SHARE MODE', {
        transaction,
      });
      deciding = approve('a');
      unanswered.push(deciding);
      await untilWaiting(1);
      await during();
    });
    expect((await deciding!).record).toMatchObject({
      decision: { status: 'ACT' },
      stop: null,
    });
    return id;
  };

  /** Nothing of a test holds the next, or comes due in it, even if it failed. */
  afterEach(async () => {
    await Promise.allSettled(unanswered.splice(0));
    await closeSupervisions();
    const { paused_at } = await get(`/projects/${projectId}`);
    if (paused_at !== null) await resume();
    const { data } = await get(`/action-stops?project_id=${projectId}`);
    for (const made of data) {
      if (made.released_at === null) await release(made);
    }
  });

  beforeAll(async () => {
    ({ adminToken, projectId, userToken } = await setupProjectWithUsers({
      prefix: 'supervisionpause',
      policyActions: [
        'supervisions:CreateSupervision',
        'supervisions:SubmitSupervisionEvent',
      ],
    }));
    ({ key: meterKey } = await createServiceKey({
      adminToken,
      projectId,
      service: 'meter',
    }));
    const project = await db.Project.findOne({
      where: { publicId: projectId },
      rejectOnEmpty: true,
    });
    projectRow = project.id;
    for (const content of [
      conformanceKind('restock'),
      conformanceKind('four-eyes'),
    ]) {
      await post('/supervision-kinds', { project_id: projectId, content });
    }
  }, 60_000);

  test('a pause holds every action, and a resume hands back what it held', async () => {
    const ordered = await restock(LOW);
    const { pending_action } = await read(ordered.id);
    expect(pending_action).toMatchObject({ action: { order_up_to: 20 } });
    const { id, subject } = await restock(ENOUGH);
    await quiet();

    await pause();
    expect(await read(ordered.id)).toMatchObject({
      pending_action: null,
      open_action: pending_action.generation,
    });
    await level(subject, LOW);
    await quiet();
    expect(await read(id)).toMatchObject({
      status: 'HELD',
      pending_action: null,
    });
    expect((await lastOf(id)).stop).toEqual({ id: projectId });

    await resume();
    expect(await read(ordered.id)).toMatchObject({ pending_action });
    await quiet();
    expect((await read(id)).pending_action).not.toBeNull();
    expect((await lastOf(id)).event.cause).toEqual({ released: true });
    expect(await get(`/supervisions/${id}/audit`)).toMatchObject({
      verified: true,
    });
  });

  test('a pause holds the approval of a person, as its preview says', async () => {
    const { preview, approve } = await proposed();
    const held = { status: 'HELD', reason: 'stopped' };

    await pause();
    expect(await preview()).toMatchObject({ decision: held, action: null });
    expect(await approve('a')).toMatchObject({
      action: null,
      record: { decision: held, stop: { id: projectId } },
    });

    await resume();
    const acts = { decision: { status: 'ACT' }, action: { proposal: 1 } };
    expect(await preview()).toMatchObject(acts);
    expect(await approve('b')).toMatchObject({
      action: acts.action,
      record: { decision: acts.decision, stop: null },
    });
  });

  test('of a pause and a stop, each holds until its own end', async () => {
    const { id, subject } = await restock(ENOUGH);
    await quiet();
    const stop = await post('/action-stops', {
      project_id: projectId,
      reason: 'x',
    });
    await pause();
    await level(subject, LOW);
    await quiet();
    await post(`/action-stops/${stop.id}/release`);
    expect(await wake(id)).toBeNull();
    expect(await findDue({ limit: 1000 })).toEqual([]);
    await resume();
    await quiet();
    expect(await read(id)).toMatchObject({ state: 'ordered' });
  });

  test('a pause holds at once, and answers after the decision under way', async () => {
    const scope = { project_id: projectId };
    const { id: workflow_id } = await post('/workflows', {
      ...scope,
      name: 'held',
      states: [
        { name: 'open', initial: true },
        { name: 'done', terminal: true },
      ],
      transitions: [{ name: 'finish', from: ['open'], to: 'done' }],
    });
    const task = await post('/tasks', { ...scope, workflow_id, title: 't' });
    let pausing: Promise<{ paused_at: string | null }> | undefined;
    await db.sequelize.transaction(async (transaction) => {
      expect(
        await readStop({ projectId: projectRow, transaction })
      ).toMatchObject({ stop: null });
      pausing = pause();
      await pollFor({
        read: waiters,
        pick: ({ length }) => {
          return length === 1 || undefined;
        },
      });
      expect((await get(`/projects/${projectId}`)).paused_at).not.toBeNull();
      expect(await get(`/tasks/${task.id}`)).toMatchObject({
        pause_reason: 'anomaly',
      });
    });
    expect((await pausing!).paused_at).not.toBeNull();
  });

  test('a stop ends what is pending at once, and answers after the decision under way', async () => {
    const { id: ordered } = await restock(LOW);
    expect(await pendingOf(ordered)).not.toBeNull();
    let stopping: ReturnType<typeof stop> | undefined;
    let answered = false;
    const acted = await whileActing(async () => {
      stopping = stop().finally(() => {
        answered = true;
      });
      await untilNotPending(ordered);
      await untilWaiting(2);
      expect(answered).toBe(false);
    });
    const made = await stopping!;
    expect(await pendingOf(acted)).toBeNull();
    await release(made);
    expect(await pendingOf(ordered)).toBeNull();
    expect(await pendingOf(acted)).toBeNull();
  });

  test('a stop is announced while the decision under way goes on', async () => {
    let answered = false;
    await whileActing(async () => {
      const [event] = await captureEvents({
        type: 'action_stops.created',
        where: ({ projectPublicId }) => {
          return projectPublicId === projectId;
        },
        action: async () => {
          void stop().then(() => {
            answered = true;
          });
        },
      });
      expect(event).toBeDefined();
      expect(answered).toBe(false);
    });
  });

  test('a stop released before the decision under way is written ends its action', async () => {
    let stopping: ReturnType<typeof stop> | undefined;
    const acted = await whileActing(async () => {
      stopping = stop();
      await release(await activeStop());
    });
    await stopping;
    expect(await pendingOf(acted)).toBeNull();
  });

  test('a stop made while a decision reads what holds ends its action', async () => {
    const { id, subject } = await restock(ENOUGH);
    await level(subject, LOW);
    let stopping: ReturnType<typeof stop> | undefined;
    const reading = jest.spyOn(db.ActionStop, 'findOne');
    reading.mockImplementationOnce(async () => {
      stopping = stop();
      await activeStop();
      return null;
    });
    const decided = await wake(id).finally(() => {
      reading.mockRestore();
    });
    expect(decided?.record.record.decision.status).toBe('ACT');
    await release(await stopping!);
    expect(await pendingOf(id)).toBeNull();
  });

  test('a stop does not wait for a pause that cannot be written', async () => {
    const { id } = await restock(LOW);
    let pausing: Promise<unknown> | undefined;
    await db.sequelize.transaction(async (transaction) => {
      await db.Project.findByPk(projectRow, {
        transaction,
        lock: transaction.LOCK.NO_KEY_UPDATE,
      });
      pausing = pause();
      await untilWaiting(1);
      const stopping = stop();
      await untilNotPending(id);
      await release(await stopping);
    });
    await pausing;
    await resume();
    expect(await pendingOf(id)).toBeNull();
  });

  test('a stop that failed to answer holds, and the same one again answers it', async () => {
    let failed: unknown;
    const acted = await whileActing(async () => {
      const stopping = authenticatedTestClient(adminToken)
        .post('/api/v1/action-stops')
        .send({ project_id: projectId, reason: 'x', idempotency_key: 'again' })
        .then(({ status }) => {
          failed = status;
        });
      await untilWaiting(2);
      await db.sequelize.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event = 'advisory'`
      );
      await stopping;
    });
    expect(failed).toBe(500);
    expect(await pendingOf(acted)).toBeNull();
    const { data } = await get(`/action-stops?project_id=${projectId}`);
    expect(await stop('again')).toEqual(data[0]);
    await release(data[0]);
    expect(await pendingOf(acted)).toBeNull();
  });

  test('a stop dated ahead, before the clock went back, hides no later action', async () => {
    const { id: before } = await restock(LOW);
    const made = await stop();
    await release(made);
    await db.sequelize.transaction(async (transaction) => {
      await db.sequelize.query(
        `SET LOCAL session_replication_role = replica;
         UPDATE action_stops SET created_at = created_at + interval '1 hour',
                released_at = released_at + interval '1 hour'
          WHERE public_id = :id`,
        { replacements: { id: made.id }, transaction }
      );
    });
    const { id: after } = await restock(LOW);
    expect(await pendingOf(after)).not.toBeNull();
    expect(await pendingOf(before)).toBeNull();
    await release(await stop());
    expect(await pendingOf(after)).toBeNull();
  });

  test('an action that does not say which stops it saw is not pending', async () => {
    const { id } = await restock(LOW);
    await db.sequelize.transaction(async (transaction) => {
      await db.sequelize.query(
        `SET LOCAL session_replication_role = replica;
         UPDATE supervision_records SET stops_seen = NULL
          WHERE supervision_id =
                (SELECT id FROM supervisions WHERE public_id = :id)`,
        { replacements: { id }, transaction }
      );
    });
    expect(await pendingOf(id)).toBeNull();
    await release(await stop());
    expect(await pendingOf(id)).toBeNull();
  });

  test('the clock decides nothing while a stop or a pause is made', async () => {
    const { id, subject } = await restock(ENOUGH);
    await level(subject, LOW);
    const { generation } = await read(id);
    await db.sequelize.transaction(async (transaction) => {
      await lockActions({ projectId: projectRow, transaction });
      await expect(wake(id)).rejects.toMatchObject({
        code: 'SUPERVISION_BUSY',
      });
    });
    expect(await read(id)).toMatchObject({ generation });
    await quiet();
    expect(await read(id)).toMatchObject({ state: 'ordered' });
  });

  test('one that was tried gives way to one that was not', async () => {
    const both = [await restock(ENOUGH), await restock(ENOUGH)];
    await quiet();
    for (const { id } of both) await makeDue(id);
    const next = async () => {
      const [{ public_id }] = await findDue({ limit: 1 });
      return public_id;
    };
    const first = await next();
    await db.Supervision.update(
      { wakeAttemptedAt: new Date() },
      { where: { publicId: first } }
    );
    const second = await next();
    expect([first, second].sort()).toEqual(
      both
        .map(({ id }) => {
          return id;
        })
        .sort()
    );
  });
});
