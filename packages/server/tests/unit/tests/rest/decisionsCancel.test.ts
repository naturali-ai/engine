import { db } from 'src/db';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { captureEvents } from '../../fixtures/eventCapture';
import { authenticatedTestClient, testClient } from '../../testClient';

const ACTIONS = [
  'deciders:CreateInlineDecision',
  'deciders:GetDecision',
  'deciders:AnswerDecision',
  'deciders:CancelDecision',
];

const ROUTE = {
  type: 'choice',
  name: 'route',
  instructions: 'Which team owns this ticket?',
  choices: [
    { value: 'billing', description: 'Charges, refunds and invoices.' },
    { value: 'technical', description: 'Errors and outages.' },
  ],
};

describe('POST /api/v1/decisions/{decision_id}/cancel', () => {
  let adminToken: string;
  let userToken: string;
  let projectId: string;
  let noPermToken: string;
  let seq = 0;

  const askPending = async (): Promise<string> => {
    const res = await authenticatedTestClient(userToken)
      .post('/api/v1/decisions')
      .send({
        project_id: projectId,
        answerer: { type: 'person' },
        questions: [ROUTE],
        input: 'Refund my order.',
      });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const cancel = (
    decisionId: string,
    body: Record<string, unknown> = {},
    token = userToken
  ) => {
    return authenticatedTestClient(token)
      .post(`/api/v1/decisions/${decisionId}/cancel`)
      .send(body);
  };

  const read = async (decisionId: string) => {
    const res = await authenticatedTestClient(userToken).get(
      `/api/v1/decisions/${decisionId}`
    );
    expect(res.status).toBe(200);
    return res.body as Record<string, unknown>;
  };

  const keyWithout = async (excluded: string): Promise<string> => {
    seq += 1;
    const policy = await authenticatedTestClient(adminToken)
      .post('/api/v1/policies')
      .send({
        document: {
          statement: [
            {
              effect: 'Allow',
              action: ACTIONS.filter((action) => {
                return action !== excluded;
              }),
            },
          ],
        },
      });
    const key = await authenticatedTestClient(userToken)
      .post('/api/v1/api-keys')
      .send({
        name: `cancel-key-${seq}`,
        project_id: projectId,
        policy_ids: [policy.body.id],
      });
    expect(key.status).toBe(201);
    return key.body.key as string;
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'decisionscancel',
      policyActions: ACTIONS,
      createNoPermUser: true,
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;
    projectId = setup.projectId;
    noPermToken = setup.noPermToken!;
  });

  test('settles a pending decision as cancelled with its reason, and announces it', async () => {
    const decisionId = await askPending();
    let res: { status: number; body: Record<string, unknown> } = {
      status: 0,
      body: {},
    };

    const events = await captureEvents({
      type: 'decisions.cancelled',
      where: (event) => {
        return event.resourceId === decisionId;
      },
      action: async () => {
        res = await cancel(decisionId, { reason: 'Nothing waits on it.' });
      },
    });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: decisionId,
      status: 'cancelled',
      cancel_reason: 'Nothing waits on it.',
      answers: null,
    });
    expect(events).toHaveLength(1);
    expect((await read(decisionId)).status).toBe('cancelled');
  });

  test('without a reason, cancel_reason is null', async () => {
    const decisionId = await askPending();

    const res = await cancel(decisionId);

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('cancelled');
    expect(res.body.cancel_reason).toBeNull();
  });

  test('a cancelled decision takes no answer', async () => {
    const decisionId = await askPending();
    expect((await cancel(decisionId)).status).toBe(200);

    const res = await authenticatedTestClient(userToken)
      .post(`/api/v1/decisions/${decisionId}/answer`)
      .send({ answers: [{ name: 'route', choice: 'billing' }] });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('DECISION_NOT_PENDING');
  });

  test('a settled decision is 409 DECISION_NOT_PENDING', async () => {
    const decisionId = await askPending();
    const answered = await authenticatedTestClient(userToken)
      .post(`/api/v1/decisions/${decisionId}/answer`)
      .send({ answers: [{ name: 'route', choice: 'billing' }] });
    expect(answered.status).toBe(200);

    const res = await cancel(decisionId);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('DECISION_NOT_PENDING');
    expect(res.body.error.meta.status).toBe('completed');
    expect((await read(decisionId)).status).toBe('completed');
  });

  test('a decision past expires_at settles expired and is 409 DECISION_NOT_PENDING', async () => {
    const decisionId = await askPending();
    await db.Decision.update(
      { expiresAt: new Date(Date.now() - 1000) },
      { where: { publicId: decisionId } }
    );

    const res = await cancel(decisionId);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('DECISION_NOT_PENDING');
    expect((await read(decisionId)).status).toBe('expired');
  });

  test('a decision the engine opened for its work is 409 DECISION_PRODUCER_OWNED', async () => {
    const decisionId = await askPending();
    // The engine opens such a decision for a held call, a parked run or a
    // parked transition; the source columns are what mark it.
    await db.Decision.update(
      { sourceType: 'task', sourceId: 'task_V1StGXR8Z5jdHi6B' },
      { where: { publicId: decisionId } }
    );

    const res = await cancel(decisionId);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('DECISION_PRODUCER_OWNED');
    expect((await read(decisionId)).status).toBe('pending');
  });

  test('an unknown field is 400', async () => {
    const decisionId = await askPending();

    const res = await cancel(decisionId, { why: 'unknown' });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
  });

  test('401 without credentials', async () => {
    const decisionId = await askPending();

    const res = await testClient
      .post(`/api/v1/decisions/${decisionId}/cancel`)
      .send({});

    expect(res.status).toBe(401);
  });

  test('a key without deciders:CancelDecision is 403, and the decision stays pending', async () => {
    const decisionId = await askPending();
    const key = await keyWithout('deciders:CancelDecision');

    const res = await cancel(decisionId, {}, key);

    expect(res.status).toBe(403);
    expect((await read(decisionId)).status).toBe('pending');
  });

  test('a user without any permission is 404', async () => {
    const decisionId = await askPending();

    const res = await cancel(decisionId, {}, noPermToken);

    expect(res.status).toBe(404);
  });
});
