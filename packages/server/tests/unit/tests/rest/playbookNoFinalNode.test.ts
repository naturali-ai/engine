import { setupProjectWithUsers, testGrant } from '../../fixtures/bootstrap';
import { createPlaybookCase } from '../../fixtures/playbookCase';
import { authenticatedTestClient } from '../../testClient';

const CASE_ACTIONS = [
  'playbooks:GetPlaybookCase',
  'playbooks:WritePlaybookCaseInputs',
  'playbooks:GetPlaybookCaseMissing',
];

const manual = (name: string) => {
  return { name, schema: { type: 'string' }, required: true, source: 'manual' };
};

/** No node is `final`: the case ends at every node. */
const DEFINITION = {
  nodes: [
    {
      id: 'intake',
      title: 'Intake',
      kind: 'collect',
      inputs: [manual('name')],
    },
    {
      id: 'review',
      title: 'Review',
      kind: 'collect',
      inputs: [
        {
          name: 'name',
          schema: { type: 'string' },
          required: true,
          source: { node_id: 'intake', field: 'output.name' },
        },
        manual('notes'),
      ],
    },
  ],
};

describe('A playbook with no final node', () => {
  let adminToken: string;
  let userToken: string;
  let playbookId: string;
  let seq = 0;

  const missing = (caseId: string, node_id: string, input: string) => {
    const schema = { type: 'string' };
    return { case_id: caseId, node_id, input, schema, required: true };
  };

  const newCase = async (body: Record<string, unknown> = {}) => {
    seq += 1;
    const res = await createPlaybookCase({
      client: authenticatedTestClient(adminToken),
      playbookId,
      body: { subject: `client-${seq}`, ...body },
    });
    expect(res.status).toBe(201);
    return res;
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'nofinal',
      policyActions: CASE_ACTIONS,
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;
    const res = await authenticatedTestClient(adminToken)
      .post('/api/v1/playbooks')
      .send({
        policy_ids: await testGrant({ token: adminToken }),
        project_id: setup.projectId,
        name: 'no-final',
        definition: DEFINITION,
      });
    expect(res.status).toBe(201);
    playbookId = res.body.id;
  });

  test('its missing inputs are read toward every node', async () => {
    const caseId = (await newCase()).body.id as string;

    const res = await authenticatedTestClient(userToken).get(
      `/api/v1/playbook-cases/${caseId}/missing`
    );

    expect(res.status).toBe(200);
    expect(
      res.body.nodes.map((node: { node_id: string; waves: unknown }) => {
        return [node.node_id, node.waves];
      })
    ).toEqual([
      ['intake', [[missing(caseId, 'intake', 'name')]]],
      [
        'review',
        [
          [missing(caseId, 'intake', 'name')],
          [missing(caseId, 'review', 'notes')],
        ],
      ],
    ]);
  });

  test('a create and a write with view: changes answer what is still needed', async () => {
    const created = await newCase({ view: 'changes' });
    const caseId = created.body.id as string;
    expect(created.body.next.inputs).toEqual([
      missing(caseId, 'intake', 'name'),
    ]);

    const written = await authenticatedTestClient(userToken)
      .post(`/api/v1/playbook-cases/${caseId}/inputs`)
      .send({
        inputs: [
          {
            node_id: 'intake',
            name: 'name',
            value: 'Ada',
            expected_revision: null,
          },
        ],
        view: 'changes',
        wait: true,
      });

    expect(written.status).toBe(200);
    expect(written.body.next.inputs).toEqual([
      missing(caseId, 'review', 'notes'),
    ]);
  });
});
