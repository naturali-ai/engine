import { db } from 'src/db';
import { advancePlaybookCase } from 'src/lib/playbookCascade';
import { flushPlaybookExecutions } from 'src/lib/playbookWorker';

import { setupProjectWithUsers, testGrant } from '../../fixtures/bootstrap';
import { createPlaybookCase } from '../../fixtures/playbookCase';
import { authenticatedTestClient } from '../../testClient';

const DEFINITION = {
  nodes: [
    {
      id: 'petition',
      title: 'Petition',
      kind: 'collect',
      inputs: [
        {
          name: 'text',
          schema: { type: 'string' },
          required: true,
          source: 'manual',
        },
      ],
    },
    {
      id: 'approval',
      title: 'Approval',
      kind: 'decision',
      final: true,
      inputs: [
        {
          name: 'text',
          schema: { type: 'string' },
          required: true,
          source: { node_id: 'petition', field: 'output.text' },
        },
      ],
    },
  ],
};

describe('A waited playbook case answer', () => {
  let adminToken: string;
  let playbookId: string;
  let seq = 0;

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'casewait',
      policyActions: ['playbooks:GetPlaybookCase'],
    });
    adminToken = setup.adminToken;
    const playbook = await authenticatedTestClient(adminToken)
      .post('/api/v1/playbooks')
      .send({
        policy_ids: await testGrant({ token: adminToken }),
        project_id: setup.projectId,
        name: 'petitions',
        definition: DEFINITION,
      });
    expect(playbook.status).toBe(201);
    playbookId = playbook.body.id;
  });

  /** A settled case awaiting the approval of its text. */
  const awaitingCase = async () => {
    seq += 1;
    const client = authenticatedTestClient(adminToken);
    const created = await createPlaybookCase({
      client,
      playbookId,
      body: { subject: `client-${seq}` },
    });
    expect(created.status).toBe(201);
    const caseId = created.body.id as string;
    const written = await client
      .post(`/api/v1/playbook-cases/${caseId}/inputs`)
      .send({
        inputs: [
          {
            node_id: 'petition',
            name: 'text',
            value: 'A refund.',
            expected_revision: null,
          },
        ],
      });
    expect(written.status).toBe(200);
    await flushPlaybookExecutions();
    return caseId;
  };

  const decisionsOf = (caseId: string) => {
    return { sourceType: 'playbook_case', sourceId: caseId };
  };

  /** Waits on the case without changing it: it is on this version already. */
  const waited = (caseId: string) => {
    return authenticatedTestClient(adminToken)
      .post(`/api/v1/playbook-cases/${caseId}/upgrade`)
      .send({ wait: true });
  };

  const approvalOf = (body: { nodes: { id: string }[] }) => {
    return body.nodes.find((node) => {
      return node.id === 'approval';
    });
  };

  test('holds until the decision of a settled execution is open', async () => {
    const caseId = await awaitingCase();
    // The state a settle leaves until the cascade opens the decision.
    expect(await db.Decision.destroy({ where: decisionsOf(caseId) })).toBe(1);
    const row = await db.PlaybookCase.findOne({ where: { publicId: caseId } });

    const [res] = await Promise.all([
      waited(caseId),
      new Promise((resolve) => {
        setTimeout(resolve, 500);
      }).then(() => {
        return advancePlaybookCase({ caseDbId: row!.id as number });
      }),
    ]);

    expect(res.status).toBe(200);
    expect(approvalOf(res.body)).toMatchObject({
      state: 'ready',
      decision_id: expect.stringMatching(/^dec_/),
    });
  });

  test.each(['cancelled', 'expired'])(
    'is not held by a decision that is %s',
    async (status) => {
      const caseId = await awaitingCase();
      await db.Decision.update({ status }, { where: decisionsOf(caseId) });

      const res = await waited(caseId);

      expect(res.status).toBe(200);
      expect(approvalOf(res.body)).toMatchObject({ decision_id: null });
    }
  );
});
