import type { JsonObject } from '@naturali/control';
import { findDue } from 'src/lib/supervisionDue';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { decodeJwtClaims } from '../../fixtures/jwtClaims';
import {
  conformanceKind,
  createServiceKey,
  levelConfig,
  makeDue,
  sendAsHost,
  setBehind,
  wake,
} from '../../fixtures/supervisions';
import { authenticatedTestClient } from '../../testClient';

const LOW = 1;
const ENOUGH = 15;

let seq = 0;

/** What keeps a supervision from going on, as a read and a list say it. */
describe('GET /api/v1/supervisions', () => {
  let adminToken: string;
  let projectId: string;
  let meterKey: string;

  const post = async (path: string, body: object = {}, token = adminToken) => {
    const answer = await authenticatedTestClient(token)
      .post(`/api/v1${path}`)
      .send(body);
    expect(answer.body.error).toBeUndefined();
    return answer.body;
  };

  const get = async (path: string, query: object = {}) => {
    const { body } = await authenticatedTestClient(adminToken)
      .get(`/api/v1${path}`)
      .query(query);
    expect(body.error).toBeUndefined();
    return body;
  };

  const level = (subject: string, count: number) => {
    const reading = {
      project_id: projectId,
      subject,
      name: 'level',
      value: { level: count },
      observed_at: new Date().toISOString(),
    };
    return post('/observations', reading, meterKey);
  };

  const create = async (count: number) => {
    seq += 1;
    const subject = `shelf:${seq}`;
    const id = String(decodeJwtClaims(adminToken).publicId);
    const { id: supervision } = await post('/supervisions', {
      project_id: projectId,
      kind: { key: 'level', version: 1 },
      config: levelConfig({ subject, person: { type: 'user', id } }),
    });
    await level(subject, count);
    return { id: supervision as string, subject };
  };

  /** One that ordered, and the action it says is to be done. */
  const ordered = async () => {
    const made = await create(LOW);
    await wake(made.id);
    const { pending_action } = await get(`/supervisions/${made.id}`);
    expect(pending_action).not.toBeNull();
    return { ...made, action: pending_action as JsonObject };
  };

  const actionsOf = async (id: string) => {
    const body = await get(`/supervisions/${id}`);
    const { pending_action, suspended_action } = body;
    return { pending: pending_action, suspended: suspended_action };
  };

  /** Whether `filter` answers the supervision: one of its two values does. */
  const listed = async (filter: string, subject: string) => {
    const found = async (value: boolean) => {
      const { data } = await get('/supervisions', { subject, [filter]: value });
      return data.length as number;
    };
    const [yes, no] = [await found(true), await found(false)];
    expect(yes + no).toBe(1);
    return yes === 1;
  };

  const stop = () => {
    return post('/action-stops', { project_id: projectId, reason: 'x' });
  };

  const release = ({ id }: { id: string }) => {
    return post(`/action-stops/${id}/release`);
  };

  const pause = () => {
    return post(`/projects/${projectId}/pause`, { reason: 'anomaly' });
  };

  const resume = () => {
    return post(`/projects/${projectId}/resume`);
  };

  beforeAll(async () => {
    ({ adminToken, projectId } = await setupProjectWithUsers({
      prefix: 'supervisionholds',
      policyActions: [],
    }));
    ({ key: meterKey } = await createServiceKey({
      adminToken,
      projectId,
      service: 'meter',
    }));
    const content = conformanceKind('level');
    await post('/supervision-kinds', { project_id: projectId, content });
  }, 60_000);

  afterEach(async () => {
    const { paused_at } = await get(`/projects/${projectId}`);
    if (paused_at !== null) await resume();
    const { data } = await get('/action-stops', { project_id: projectId });
    for (const made of data) {
      if (made.released_at === null) await release(made);
    }
  });

  describe('suspended_action', () => {
    test('a stop suspends an action for good, until its effect is seen', async () => {
      const { id, subject, action } = await ordered();
      expect(await actionsOf(id)).toEqual({ pending: action, suspended: null });
      expect(await listed('suspended_action', subject)).toBe(false);

      const made = await stop();
      const stopped = {
        pending: null,
        suspended: { ...action, reason: 'stopped' },
      };
      expect(await actionsOf(id)).toEqual(stopped);
      await release(made);
      expect(await actionsOf(id)).toEqual(stopped);
      await sendAsHost({ id });
      expect(await actionsOf(id)).toEqual(stopped);
      expect(await listed('suspended_action', subject)).toBe(true);
      expect(await listed('pending_action', subject)).toBe(false);

      await level(subject, ENOUGH);
      await wake(id);
      expect(await actionsOf(id)).toEqual({ pending: null, suspended: null });
      expect(await listed('suspended_action', subject)).toBe(false);
    });

    test('a pause suspends it until the resume', async () => {
      const { id, subject, action } = await ordered();
      await pause();
      expect(await actionsOf(id)).toEqual({
        pending: null,
        suspended: { ...action, reason: 'paused' },
      });
      expect(await listed('suspended_action', subject)).toBe(true);
      await resume();
      expect(await actionsOf(id)).toEqual({ pending: action, suspended: null });
    });

    test('of a stop and a pause it says the stop, which no resume ends', async () => {
      const { id, action } = await ordered();
      await pause();
      await release(await stop());
      const suspended = { ...action, reason: 'stopped' };
      expect(await actionsOf(id)).toEqual({ pending: null, suspended });
      await resume();
      expect(await actionsOf(id)).toEqual({ pending: null, suspended });
    });

    test('nothing is suspended past its deadline', async () => {
      const { id, subject } = await ordered();
      await stop();
      await setBehind(`action_until = now() - interval '1 second'`, id);
      expect(await actionsOf(id)).toEqual({ pending: null, suspended: null });
      expect(await listed('suspended_action', subject)).toBe(false);
    });

    test('what a stop held was never an action', async () => {
      await stop();
      const { id } = await create(LOW);
      await wake(id);
      expect(await get(`/supervisions/${id}`)).toMatchObject({
        status: 'HELD',
        open_action: null,
        pending_action: null,
        suspended_action: null,
      });
    });
  });

  describe('due', () => {
    const isDue = async ({ id, subject }: { id: string; subject: string }) => {
      const due = await listed('due', subject);
      const found = await findDue({ limit: 1000 });
      expect(
        found.some(({ public_id }) => {
          return public_id === id;
        })
      ).toBe(due);
      return due;
    };

    test('lists what the clock is to decide, whichever way it came due', async () => {
      const made = await create(ENOUGH);
      expect(await isDue(made)).toBe(true);
      await wake(made.id);
      expect(await isDue(made)).toBe(false);

      await level(made.subject, ENOUGH);
      expect(await isDue(made)).toBe(true);
      await wake(made.id);
      expect(await isDue(made)).toBe(false);

      await makeDue(made.id);
      expect(await isDue(made)).toBe(true);
      await setBehind('closed_at = now()', made.id);
      expect(await isDue(made)).toBe(false);
    });

    test('under a pause a reading is due, and what is held only once it ends', async () => {
      const [made, other] = [await create(ENOUGH), await create(ENOUGH)];
      await wake(made.id);
      await pause();
      await level(made.subject, LOW);
      await level(other.subject, LOW);
      expect(await isDue(made)).toBe(true);
      await wake(made.id);
      await wake(other.id);
      expect(await isDue(made)).toBe(false);
      await resume();
      expect(await isDue(made)).toBe(true);
      await setBehind('closed_at = now()', made.id);
      expect(await isDue(made)).toBe(false);
    });
  });
});
