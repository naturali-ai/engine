import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient, testClient } from '../../testClient';

const ROUTE = {
  type: 'choice',
  name: 'route',
  instructions: 'Which team owns this ticket?',
  choices: [
    { value: 'billing', description: 'Charges, refunds and invoices.' },
    { value: 'technical', description: 'Errors and outages.' },
  ],
};

describe('GET /api/v1/decisions?metadata=', () => {
  let userToken: string;
  let projectId: string;

  const ask = async (metadata?: Record<string, unknown>) => {
    const res = await authenticatedTestClient(userToken)
      .post('/api/v1/decisions')
      .send({
        project_id: projectId,
        answerer: { type: 'person' },
        questions: [ROUTE],
        input: 'Refund my order.',
        ...(metadata ? { metadata } : {}),
      });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const list = (metadata: string) => {
    return authenticatedTestClient(userToken)
      .get('/api/v1/decisions')
      .query({ project_id: projectId, metadata, limit: 100 });
  };

  const idsOf = (body: { data: { id: string }[] }) => {
    return body.data.map((decision) => {
      return decision.id;
    });
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'decisionsmetadata',
      policyActions: [
        'deciders:CreateInlineDecision',
        'deciders:ListDecisions',
      ],
    });
    userToken = setup.userToken;
    projectId = setup.projectId;
  });

  test('keeps only the decisions whose metadata holds every pair given', async () => {
    const tagged = await ask({ product: 'track', task: 'task_1', rank: 3 });
    const otherTask = await ask({ product: 'track', task: 'task_2' });
    const untagged = await ask();

    const res = await list(
      JSON.stringify({ product: 'track', task: 'task_1' })
    );

    expect(res.status).toBe(200);
    expect(idsOf(res.body)).toEqual([tagged]);
    expect(idsOf(res.body)).not.toContain(otherTask);
    expect(idsOf(res.body)).not.toContain(untagged);
  });

  test('a number matches only the number, never its string spelling', async () => {
    const numbered = await ask({ batch: 'numbers', rank: 3 });
    await ask({ batch: 'numbers', rank: '3' });

    const res = await list(JSON.stringify({ batch: 'numbers', rank: 3 }));

    expect(res.status).toBe(200);
    expect(idsOf(res.body)).toEqual([numbered]);
  });

  test('a range orders the field', async () => {
    await ask({ batch: 'ranges', rank: 1 });
    const high = await ask({ batch: 'ranges', rank: 5 });

    const res = await list(
      JSON.stringify({ batch: 'ranges', rank: { gte: 3 } })
    );

    expect(res.status).toBe(200);
    expect(idsOf(res.body)).toEqual([high]);
  });

  test('a filter that is not a JSON object is 400', async () => {
    const res = await list('product:track');

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
  });

  test('401 without credentials', async () => {
    const res = await testClient
      .get('/api/v1/decisions')
      .query({ project_id: projectId, metadata: '{}' });

    expect(res.status).toBe(401);
  });
});
