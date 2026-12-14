import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient } from '../../testClient';

const ACTIONS = [
  'deciders:CreateDecider',
  'deciders:CreateDecision',
  'deciders:CreateInlineDecision',
  'deciders:ListDecisions',
  'deciders:GetDecision',
  'deciders:AnswerDecision',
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

describe('Decisions asked of a person with no deadline', () => {
  let userToken: string;
  let projectId: string;
  let personDeciderId: string;

  const inline = (body: Record<string, unknown>) => {
    return authenticatedTestClient(userToken)
      .post('/api/v1/decisions')
      .send({
        project_id: projectId,
        answerer: { type: 'person' },
        questions: [ROUTE],
        input: 'Refund my order.',
        ...body,
      });
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'decisionsnodeadline',
      policyActions: ACTIONS,
    });
    userToken = setup.userToken;
    projectId = setup.projectId;
    const decider = await authenticatedTestClient(userToken)
      .post('/api/v1/deciders')
      .send({
        project_id: projectId,
        name: 'review',
        answerer: { type: 'person' },
        questions: [ROUTE],
      });
    expect(decider.status).toBe(201);
    personDeciderId = decider.body.id;
  });

  describe('POST /api/v1/decisions', () => {
    test('expires_in: null writes no expires_at, and the expiry sweep leaves it pending', async () => {
      const res = await inline({ expires_in: null });

      expect(res.status).toBe(201);
      expect(res.body.status).toBe('pending');
      expect(res.body.expires_at).toBeNull();

      const { sweepExpiredDecisions } =
        await import('src/lib/decisionsScheduler');
      await sweepExpiredDecisions({
        now: new Date(Date.now() + 365 * 24 * 3600 * 1000),
      });
      const read = await authenticatedTestClient(userToken).get(
        `/api/v1/decisions/${res.body.id}`
      );
      expect(read.body.status).toBe('pending');
    });

    test('a decision with no deadline is answered', async () => {
      const created = await inline({ expires_in: null });

      const res = await authenticatedTestClient(userToken)
        .post(`/api/v1/decisions/${created.body.id}/answer`)
        .send({ answers: [{ name: 'route', choice: 'billing' }] });

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('completed');
    });

    test('omitting expires_in keeps the one-day default', async () => {
      const res = await inline({});

      expect(res.status).toBe(201);
      const expiresIn =
        new Date(res.body.expires_at).getTime() -
        new Date(res.body.created_at).getTime();
      expect(Math.round(expiresIn / 1000)).toBe(86400);
    });
  });

  describe('POST /api/v1/deciders/{decider_id}/decisions', () => {
    test('expires_in: null on a person decider writes no expires_at', async () => {
      const res = await authenticatedTestClient(userToken)
        .post(`/api/v1/deciders/${personDeciderId}/decisions`)
        .send({ input: 'Refund my order.', expires_in: null });

      expect(res.status).toBe(201);
      expect(res.body.status).toBe('pending');
      expect(res.body.expires_at).toBeNull();
    });
  });
});
