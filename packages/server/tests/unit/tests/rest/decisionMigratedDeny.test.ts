import {
  rewriteHumanInputGrants,
  rewritePlaybookConfirmGrants,
} from '@naturali/engine-postgresdb';
import { db } from 'src/db';

import {
  approveDecision,
  openApproval,
} from '../../fixtures/approvalDecisions';
import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient, loginAs, testClient } from '../../testClient';

/**
 * A Deny on confirming a playbook node or submitting human input, as the
 * decision-node migrations rewrite it, denies answering exactly the decisions
 * that work opens.
 */
describe('A migrated Deny on answering decisions', () => {
  let adminToken: string;
  let deniedToken: string;
  let projectId: string;
  let projectInternalId: number;

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'migrateddeny',
      policyActions: ['deciders:GetDecision'],
    });
    adminToken = setup.adminToken;
    projectId = setup.projectId;
    const project = await db.Project.findOne({
      where: { publicId: projectId },
    });
    projectInternalId = project!.id as number;
    const project_ = `srn:project/${projectId}`;
    const stored = {
      statement: [
        {
          effect: 'Allow',
          action: ['deciders:GetDecision', 'deciders:AnswerDecision'],
          resource: [project_],
        },
        {
          effect: 'Deny',
          action: ['playbooks:ConfirmPlaybookCaseNode'],
          resource: [project_],
        },
        {
          effect: 'Deny',
          action: ['orchestrations:SubmitHumanInput'],
          resource: [project_],
        },
      ],
    };
    const document = rewriteHumanInputGrants(
      rewritePlaybookConfirmGrants(stored)
    );
    const user = await authenticatedTestClient(adminToken)
      .post('/api/v1/users')
      .send({ username: 'migrateddenied', password: 'migrateddeniedpass' });
    const policy = await authenticatedTestClient(adminToken)
      .post('/api/v1/policies')
      .send({ document });
    expect(policy.status).toBe(201);
    await authenticatedTestClient(adminToken)
      .put(`/api/v1/users/${user.body.id}/policies`)
      .send({ policy_ids: [policy.body.id] });
    deniedToken = await loginAs('migrateddenied', 'migrateddeniedpass');
  });

  test.each([
    ['playbook_case', 'pcase_missing0000'],
    ['orchestration_run', 'orun_missing00000'],
  ] as const)('denies answering a %s decision', async (type, id) => {
    const seeded = await openApproval({
      projectId: projectInternalId,
      source: { type, id, node: 'n' },
    });

    const res = await approveDecision({ token: deniedToken, id: seeded.id });

    expect(res.status).toBe(403);
  });

  test("answers another producer's decision", async () => {
    const seeded = await openApproval({ projectId: projectInternalId });

    const res = await approveDecision({ token: deniedToken, id: seeded.id });

    expect(res.status).toBe(200);
  });

  test('answers a decision opened through the API', async () => {
    const created = await authenticatedTestClient(adminToken)
      .post('/api/v1/decisions')
      .send({
        project_id: projectId,
        answerer: { type: 'person' },
        questions: [{ type: 'predicate', name: 'ok', instructions: 'Ok?' }],
        input: 'x',
      });
    expect(created.status).toBe(201);

    const res = await authenticatedTestClient(deniedToken)
      .post(`/api/v1/decisions/${created.body.id}/answer`)
      .send({ answers: [{ name: 'ok', probability: 1 }] });

    expect(res.status).toBe(200);
  });

  test('is 401 without a credential', async () => {
    const seeded = await openApproval({ projectId: projectInternalId });

    const res = await testClient
      .post(`/api/v1/decisions/${seeded.id}/answer`)
      .send({ answers: [] });

    expect(res.status).toBe(401);
  });
});
