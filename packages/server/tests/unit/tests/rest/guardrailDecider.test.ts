import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient, testClient } from '../../testClient';

// A guardrail's `decider_id` names the decider whose decision a
// `require_decision` outcome opens; that decider asks one approval question.

const APPROVAL = [
  {
    type: 'approval',
    name: 'approve',
    instructions: 'Should the held call run?',
  },
];

const PREDICATE = [
  { type: 'predicate', name: 'ok', instructions: 'Is the call safe?' },
];

const DOCUMENT = { class: 'require_decision' };

describe('guardrail decider_id', () => {
  let userToken: string;
  let noPermToken: string;
  let projectId: string;
  let otherProjectId: string;
  let policyId: string;
  let seq = 0;

  const unique = (base: string): string => {
    seq += 1;
    return `${base}-${seq}`;
  };

  const createDecider = async (args: {
    questions: unknown[];
    project?: string;
  }): Promise<string> => {
    const res = await authenticatedTestClient(userToken)
      .post('/api/v1/deciders')
      .send({
        project_id: args.project ?? projectId,
        policy_ids: [policyId],
        name: unique('approver'),
        answerer: { type: 'person' },
        questions: args.questions,
      });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const createGuardrail = (body: Record<string, unknown>) => {
    return authenticatedTestClient(userToken)
      .post('/api/v1/guardrails')
      .send({
        project_id: projectId,
        name: unique('gated'),
        document: DOCUMENT,
        ...body,
      });
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'guarddecider',
      policyActions: [
        'guardrails:CreateGuardrail',
        'guardrails:GetGuardrail',
        'guardrails:UpdateGuardrail',
        'deciders:CreateDecider',
        'deciders:UpdateDecider',
        'deciders:DeleteDecider',
        'deciders:CreateDecision',
      ],
      createOtherProject: true,
      createNoPermUser: true,
    });
    userToken = setup.userToken;
    noPermToken = setup.noPermToken!;
    projectId = setup.projectId;
    otherProjectId = setup.otherProjectId!;
    policyId = setup.policyId!;
  });

  describe('POST /api/v1/guardrails', () => {
    test('stores and returns an approval decider', async () => {
      const deciderId = await createDecider({ questions: APPROVAL });
      const res = await createGuardrail({ decider_id: deciderId });
      expect(res.status).toBe(201);
      expect(res.body.decider_id).toBe(deciderId);

      const read = await authenticatedTestClient(userToken).get(
        `/api/v1/guardrails/${res.body.id}`
      );
      expect(read.status).toBe(200);
      expect(read.body.decider_id).toBe(deciderId);
    });

    test('a guardrail naming no decider reads null', async () => {
      const res = await createGuardrail({});
      expect(res.status).toBe(201);
      expect(res.body.decider_id).toBeNull();
    });

    test('a decider asking no approval question is 400', async () => {
      const deciderId = await createDecider({ questions: PREDICATE });
      const res = await createGuardrail({ decider_id: deciderId });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expect(res.body.error.meta).toMatchObject({
        field: 'decider_id',
        decider_id: deciderId,
      });
    });

    test('a decider of another project is 400', async () => {
      const deciderId = await createDecider({
        questions: APPROVAL,
        project: otherProjectId,
      });
      const res = await createGuardrail({ decider_id: deciderId });
      expect(res.status).toBe(400);
      expect(res.body.error.meta).toMatchObject({ field: 'decider_id' });
    });

    test('unauthenticated is 401', async () => {
      const res = await testClient
        .post('/api/v1/guardrails')
        .send({ project_id: projectId, name: 'x', document: DOCUMENT });
      expect(res.status).toBe(401);
    });

    test('a caller without the permission is 403', async () => {
      const deciderId = await createDecider({ questions: APPROVAL });
      const res = await authenticatedTestClient(noPermToken)
        .post('/api/v1/guardrails')
        .send({
          project_id: projectId,
          name: unique('denied'),
          document: DOCUMENT,
          decider_id: deciderId,
        });
      expect(res.status).toBe(403);
    });
  });

  describe('PATCH /api/v1/guardrails/{guardrail_id}', () => {
    test('sets and clears the decider', async () => {
      const deciderId = await createDecider({ questions: APPROVAL });
      const created = await createGuardrail({});
      const set = await authenticatedTestClient(userToken)
        .patch(`/api/v1/guardrails/${created.body.id}`)
        .send({ decider_id: deciderId });
      expect(set.status).toBe(200);
      expect(set.body.decider_id).toBe(deciderId);

      const cleared = await authenticatedTestClient(userToken)
        .patch(`/api/v1/guardrails/${created.body.id}`)
        .send({ decider_id: null });
      expect(cleared.status).toBe(200);
      expect(cleared.body.decider_id).toBeNull();
    });

    test('an unknown decider is 400', async () => {
      const created = await createGuardrail({});
      const res = await authenticatedTestClient(userToken)
        .patch(`/api/v1/guardrails/${created.body.id}`)
        .send({ decider_id: 'dcd_unknownunknown' });
      expect(res.status).toBe(400);
      expect(res.body.error.meta).toMatchObject({ field: 'decider_id' });
    });
  });

  describe('a decider a guardrail names', () => {
    test('keeps its approval question', async () => {
      const deciderId = await createDecider({ questions: APPROVAL });
      const guardrail = await createGuardrail({ decider_id: deciderId });
      const res = await authenticatedTestClient(userToken)
        .patch(`/api/v1/deciders/${deciderId}`)
        .send({ questions: PREDICATE });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expect(res.body.error.meta).toMatchObject({
        field: 'questions',
        guardrail_ids: [guardrail.body.id],
      });
    });

    test('is not deleted while named', async () => {
      const deciderId = await createDecider({ questions: APPROVAL });
      const guardrail = await createGuardrail({ decider_id: deciderId });
      const res = await authenticatedTestClient(userToken).delete(
        `/api/v1/deciders/${deciderId}`
      );
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('DECIDER_HAS_DEPENDENTS');
      expect(res.body.error.meta.guardrail_ids).toEqual([guardrail.body.id]);
    });
  });

  describe('POST /api/v1/deciders/{decider_id}/decisions', () => {
    test('an approval decider decides only a held call', async () => {
      const deciderId = await createDecider({ questions: APPROVAL });
      const res = await authenticatedTestClient(userToken)
        .post(`/api/v1/deciders/${deciderId}/decisions`)
        .send({ input: 'x' });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expect(res.body.error.meta).toMatchObject({ decider_id: deciderId });
    });
  });

  describe('POST /api/v1/deciders', () => {
    test('an approval question beside another is 400', async () => {
      const res = await authenticatedTestClient(userToken)
        .post('/api/v1/deciders')
        .send({
          project_id: projectId,
          policy_ids: [policyId],
          name: unique('mixed'),
          answerer: { type: 'person' },
          questions: [...APPROVAL, ...PREDICATE],
        });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });
  });
});
