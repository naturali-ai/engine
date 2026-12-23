import { db } from 'src/db';
import { sweepExpiredTraceContent } from 'src/lib/contentRetention';
import { decisionExpiries } from 'src/lib/decisionExpiryQueue';
import { registerDecisionSettledHandler } from 'src/lib/decisionHeldWork';
import { sweepOverdueDecisions } from 'src/lib/decisionsScheduler';
import { claimItems, drainQueue } from 'src/lib/queue';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { captureEvents } from '../../fixtures/eventCapture';
import { authenticatedTestClient } from '../../testClient';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * What settles or purges what a person was asked, driven as its worker or
 * scheduler tick (unit tests never import `server.ts`): the queue expires a
 * `pending` decision at `expires_at`, and the retention sweep purges its input.
 */
const later = (ms: number) => {
  return new Date(Date.now() + ms);
};

const drain = (ms: number) => {
  return drainQueue({ queue: decisionExpiries, now: later(ms) });
};

describe('decisions waiting on a person', () => {
  let adminToken: string;
  let projectId: string;
  let deciderId: string;

  const read = (decisionId: string) => {
    return authenticatedTestClient(adminToken).get(
      `/api/v1/decisions/${decisionId}`
    );
  };

  const askPending = async (): Promise<string> => {
    const res = await authenticatedTestClient(adminToken)
      .post(`/api/v1/deciders/${deciderId}/decisions`)
      .send({ input: 'Approve this refund?', expires_in: 60 });
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('pending');
    return res.body.id as string;
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'decisionsexpiry',
      policyActions: [],
    });
    adminToken = setup.adminToken;
    projectId = setup.projectId;
    const decider = await authenticatedTestClient(adminToken)
      .post('/api/v1/deciders')
      .send({
        project_id: projectId,
        name: 'refund-review',
        answerer: { type: 'person' },
        questions: [
          {
            type: 'predicate',
            name: 'approve',
            instructions: 'Approve the refund?',
          },
        ],
      });
    expect(decider.status).toBe(201);
    deciderId = decider.body.id;
  });

  test('a pending decision past expires_at settles expired, announced, and cannot be answered', async () => {
    const decisionId = await askPending();

    const events = await captureEvents({
      type: 'decisions.expired',
      where: (event) => {
        return event.resourceId === decisionId;
      },
      action: () => {
        return drain(DAY_MS);
      },
    });

    expect(events).toHaveLength(1);
    expect((await read(decisionId)).body.status).toBe('expired');
    const answered = await authenticatedTestClient(adminToken)
      .post(`/api/v1/decisions/${decisionId}/answer`)
      .send({ answers: [{ name: 'approve', probability: 1 }] });
    expect(answered.status).toBe(409);
    expect(answered.body.error.code).toBe('DECISION_EXPIRED');
  });

  test('a decision inside its window is left pending', async () => {
    const decisionId = await askPending();

    expect(await drain(0)).toBe(0);

    expect((await read(decisionId)).body.status).toBe('pending');
  });

  const expiredEvents = (decisionId: string, action: () => Promise<number>) => {
    return captureEvents({
      type: 'decisions.expired',
      where: (event) => {
        return event.resourceId === decisionId;
      },
      action,
    });
  };

  test('an answer before the deadline makes its item do nothing', async () => {
    const decisionId = await askPending();
    const answered = await authenticatedTestClient(adminToken)
      .post(`/api/v1/decisions/${decisionId}/answer`)
      .send({ answers: [{ name: 'approve', probability: 1 }] });
    expect(answered.status).toBe(200);

    const events = await expiredEvents(decisionId, () => {
      return drain(DAY_MS);
    });

    expect(events).toHaveLength(0);
    expect((await read(decisionId)).body.status).toBe('completed');
    expect(
      await db.QueueItem.count({ where: { queue: decisionExpiries.name } })
    ).toBe(0);
  });

  test('a worker that died after the write leaves the next to resume its work', async () => {
    const decisionId = await askPending();
    const resumed: string[] = [];
    registerDecisionSettledHandler(async ({ row }) => {
      resumed.push(row.publicId);
    });
    await claimItems({
      queue: decisionExpiries,
      limit: 10,
      now: later(DAY_MS),
    });
    await db.Decision.update(
      { status: 'expired' },
      { where: { publicId: decisionId } }
    );

    await drain(2 * DAY_MS);

    expect(resumed).toEqual([decisionId]);
  });

  test('one the previous release opened, with no item, expires past the grace', async () => {
    const decisionId = await askPending();
    await db.QueueItem.destroy({ where: { queue: decisionExpiries.name } });

    expect(await sweepOverdueDecisions({ now: later(61_000) })).toBe(0);
    const events = await expiredEvents(decisionId, () => {
      return sweepOverdueDecisions({ now: later(DAY_MS) });
    });

    expect(events).toHaveLength(1);
    expect((await read(decisionId)).body.status).toBe('expired');
  });

  test('the retention sweep purges the stored input past the project window', async () => {
    const decisionId = await askPending();
    const patched = await authenticatedTestClient(adminToken)
      .patch(`/api/v1/projects/${projectId}`)
      .send({ trace_content_retention_days: 1 });
    expect(patched.status).toBe(200);

    await sweepExpiredTraceContent({ now: new Date(Date.now() + 2 * DAY_MS) });

    const after = await read(decisionId);
    expect(after.body.input).toBeNull();
    expect(after.body.status).toBe('pending');
  });
});
