import { db } from 'src/db';

import {
  createScopedPrincipal,
  setupProjectWithUsers,
} from '../../fixtures/bootstrap';
import { authenticatedTestClient } from '../../testClient';

/** What a stop does to a decision is in `supervisions.test.ts`. */

const ACTIONS = [
  'supervisions:CreateActionStop',
  'supervisions:ListActionStops',
  'supervisions:ReleaseActionStop',
];

const REUSED = { status: 409, code: 'IDEMPOTENCY_KEY_REUSED' };

type Sent = { reason?: string; key?: string; token?: string; project?: string };

describe('POST /api/v1/action-stops with an Idempotency-Key', () => {
  let projectId: string;
  let otherProjectId: string | undefined;
  let adminToken: string;
  let userToken: string;
  let otherToken: string;

  const stop = async (sent: Sent) => {
    const { reason = 'wrong prices', key, token, project = projectId } = sent;
    const { status, body } = await authenticatedTestClient(token ?? userToken)
      .post('/api/v1/action-stops')
      .set(key ? { 'Idempotency-Key': key } : {})
      .send({ project_id: project, reason });
    return { status, body };
  };

  const refusal = async (sent: Sent) => {
    const { status, body } = await stop(sent);
    return { status, code: body.error?.code };
  };

  const release = async (id: string) => {
    const { status, body } = await authenticatedTestClient(userToken).post(
      `/api/v1/action-stops/${id}/release`
    );
    expect(status).toBe(200);
    return body;
  };

  const activeIds = async (): Promise<string[]> => {
    const { body } = await authenticatedTestClient(userToken)
      .get('/api/v1/action-stops')
      .query({ project_id: projectId, limit: 100 });
    return body.data.flatMap(
      (each: { id: string; released_at: string | null }) => {
        return each.released_at === null ? [each.id] : [];
      }
    );
  };

  beforeAll(async () => {
    ({ projectId, otherProjectId, adminToken, userToken } =
      await setupProjectWithUsers({
        prefix: 'actionstops',
        policyActions: [...ACTIONS, 'api-keys:CreateApiKey'],
        createOtherProject: true,
      }));
    otherToken = await createScopedPrincipal({
      adminToken,
      projectId,
      username: 'actionstopsother',
      actions: ACTIONS,
    });
  }, 60_000);

  afterEach(async () => {
    for (const id of await activeIds()) await release(id);
  });

  test('a retry answers the stop already made, and its release ends the hold', async () => {
    const first = await stop({ key: 'stop-1' });
    expect(first.status).toBe(201);
    const again = await stop({ key: 'stop-1' });
    expect(again).toEqual({ status: 200, body: first.body });
    await release(first.body.id);
    expect(await activeIds()).toEqual([]);
  });

  test('a release has the time of the database, to the millisecond, not of a process ahead', async () => {
    const { body } = await stop({});
    jest.useFakeTimers({ advanceTimers: true, now: Date.now() + 60_000 });
    try {
      await release(body.id);
    } finally {
      jest.useRealTimers();
    }
    const [rows] = await db.sequelize.query(
      `SELECT released_at BETWEEN created_at AND clock_timestamp() AS within,
              released_at = date_trunc('milliseconds', released_at) AS exact
         FROM action_stops WHERE public_id = :id`,
      { replacements: { id: body.id } }
    );
    expect(rows).toEqual([{ within: true, exact: true }]);
  });

  test('twelve at once make one', async () => {
    const answers = await Promise.all(
      Array.from({ length: 12 }, () => {
        return stop({ key: 'stop-2' });
      })
    );
    const statuses = answers.map(({ status }) => {
      return status;
    });
    expect(statuses.sort()).toEqual([...Array(11).fill(200), 201]);
    expect(await activeIds()).toHaveLength(1);
  });

  test('a retry after the release answers it, and stops nothing', async () => {
    const { body } = await stop({ key: 'stop-3' });
    const released = await release(body.id);
    expect(await stop({ key: 'stop-3' })).toEqual({
      status: 200,
      body: released,
    });
    expect(await activeIds()).toEqual([]);
  });

  test('409 for another reason, or through another credential', async () => {
    const { body: made } = await stop({ key: 'stop-4' });
    expect(await refusal({ key: 'stop-4', reason: 'another' })).toEqual(REUSED);
    const { body: apiKey } = await authenticatedTestClient(userToken)
      .post('/api/v1/api-keys')
      .send({ name: 'stops', project_id: projectId });
    expect(await refusal({ key: 'stop-4', token: apiKey.key })).toEqual(REUSED);
    expect(await activeIds()).toEqual([made.id]);
  });

  test('two people may each stop under one key, and one twice under none', async () => {
    expect((await stop({ key: 'stop-5' })).status).toBe(201);
    expect((await stop({ key: 'stop-5', token: otherToken })).status).toBe(201);
    expect((await stop({})).status).toBe(201);
    expect((await stop({})).status).toBe(201);
    expect(await activeIds()).toHaveLength(4);
  });

  test('a key of one project never answers in another', async () => {
    const token = adminToken;
    const { body } = await stop({ key: 'stop-6', token });
    const other = await stop({ key: 'stop-6', token, project: otherProjectId });
    expect(other.status).toBe(201);
    expect(other.body.id).not.toBe(body.id);
  });

  test.each([
    ['a null character', 'wrong\u0000prices'],
    ['half of a surrogate pair', 'wrong \ud83d'],
  ])('400 for a reason with %s, which nothing keeps', async (_, reason) => {
    const { status, body } = await stop({ reason });
    expect({ status, ...body.error }).toMatchObject({
      status: 400,
      code: 'VALIDATION_FAILED',
      meta: { field: 'reason' },
    });
    expect(await activeIds()).toEqual([]);
  });

  test('a key is written with its stop, and never after', async () => {
    const { body } = await stop({});
    const rewrite = db.ActionStop.update(
      { idempotencyKey: 'late' },
      { where: { publicId: body.id } }
    );
    await expect(rewrite).rejects.toThrow('changes only by its one release');
  });
});
