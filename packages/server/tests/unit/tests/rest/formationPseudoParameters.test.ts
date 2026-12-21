import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient } from '../../testClient';

/** `${ProjectId}` in a `sub` names the deploying project without a declared parameter. */
describe('the ProjectId pseudo-parameter', () => {
  let adminToken: string;
  let projectId: string;

  const client = () => {
    return authenticatedTestClient(adminToken);
  };

  const template = {
    resources: {
      ToolPolicy: {
        type: 'policy',
        properties: {
          document: {
            statement: [
              {
                effect: 'Allow',
                action: ['tools:CallTool'],
                resource: [{ sub: 'srn:project/${ProjectId}/tool/*' }],
              },
            ],
          },
        },
      },
    },
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'fmpseudo',
      policyActions: [],
      createOtherProject: false,
      createNoPermUser: false,
    });
    adminToken = setup.adminToken;
    projectId = setup.projectId;
  });

  test('validate accepts it', async () => {
    const res = await client()
      .post('/api/v1/formations/validate')
      .send({ template });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ valid: true, errors: [] });
  });

  test('plan resolves it to the project id', async () => {
    const res = await client()
      .post('/api/v1/formations/plan')
      .send({ project_id: projectId, template });

    expect(res.status).toBe(200);
    expect(
      res.body.changes[0].diff.desired.document.statement[0].resource
    ).toEqual([`srn:project/${projectId}/tool/*`]);
  });

  test('a deploy stores the resolved SRN', async () => {
    const created = await client()
      .post('/api/v1/formations')
      .send({ project_id: projectId, name: 'pseudo-project-id', template });
    expect(created.status).toBe(201);
    expect(created.body.status).toBe('active');
    expect(
      created.body.template.resources.ToolPolicy.properties.document
        .statement[0].resource
    ).toEqual([{ sub: 'srn:project/${ProjectId}/tool/*' }]);

    const policyId = created.body.resources.find(
      (resource: { logical_id: string }) => {
        return resource.logical_id === 'ToolPolicy';
      }
    ).physical_resource_id;
    const policy = await client().get(`/api/v1/policies/${policyId}`);

    expect(policy.body.document.statement[0].resource).toEqual([
      `srn:project/${projectId}/tool/*`,
    ]);
  });
});
