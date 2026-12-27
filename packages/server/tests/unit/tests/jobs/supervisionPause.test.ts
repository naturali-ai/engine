import type { JsonObject } from '@naturali/control';
import { db } from 'src/db';
import { readStop } from 'src/lib/actionStops';
import { lockActions } from 'src/lib/projectHold';
import { wakeDueSupervisions } from 'src/lib/supervisionClock';
import { findDue } from 'src/lib/supervisionDue';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { decodeJwtClaims } from '../../fixtures/jwtClaims';
import { pollFor } from '../../fixtures/poll';
import {
  conformanceKind,
  createServiceKey,
  makeDue,
  restockConfig,
  wake,
} from '../../fixtures/supervisions';
import { authenticatedTestClient } from '../../testClient';

/** `restock`, whose subject its memory decides, so that no reading wakes it. */
const unwatched = (): JsonObject => {
  const kind = conformanceKind('restock') as JsonObject & {
    inputs: { observation: JsonObject }[];
  };
  const [input] = kind.inputs;
  const config = { var: 'config.subject' };
  const subject = {
    if: [{ '==': [{ var: 'memory.state' }, 'normal'] }, config, config],
  };
  const observation = { ...input.observation, subject };
  return { ...kind, key: 'unwatched', inputs: [{ ...input, observation }] };
};

const LOW = 1;
const ENOUGH = 15;

let seq = 0;

describe('what holds the actions of a project', () => {
  let adminToken: string;
  let projectId: string;
  let projectRow: number;
  let meterKey: string;
  let userToken: string;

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
  const restock = async (qty: number, key = 'restock') => {
    seq += 1;
    const id = String(decodeJwtClaims(adminToken).publicId);
    const { id: supervision, subject } = await post('/supervisions', {
      project_id: projectId,
      kind: { key, version: 2 },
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
    return post(`/projects/${projectId}/pause`, { reason: 'anomaly' });
  };

  const resume = () => {
    return post(`/projects/${projectId}/resume`);
  };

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
      unwatched(),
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
          subject: 'change:1',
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

  test('a pause waits for the decision under way', async () => {
    let pausing: Promise<{ paused_at: string | null }> | undefined;
    await db.sequelize.transaction(async (transaction) => {
      expect(await readStop({ projectId: projectRow, transaction })).toBeNull();
      pausing = pause();
      await pollFor({
        read: waiters,
        pick: ({ length }) => {
          return length === 1 || undefined;
        },
      });
      expect((await get(`/projects/${projectId}`)).paused_at).toBeNull();
    });
    expect((await pausing!).paused_at).not.toBeNull();
    await resume();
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
    await quiet();
  });

  test('a subject the config does not fix is read, and its place recorded', async () => {
    const { id } = await restock(ENOUGH, 'unwatched');
    const { decision, seen, inputs } = await lastOf(id);
    expect(decision).toMatchObject({ reason: 'level_ok' });
    expect(Object.keys(seen)).toHaveLength(1);
    expect(inputs[0].chosen).toHaveLength(1);
  });
});
