import { PSEUDO_PARAMETER_NAMES } from 'src/lib/formationPseudoParameters';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient } from '../../testClient';

/** `${ProjectId}` in a `sub` names the deploying project without a declared parameter. */
describe('the ProjectId pseudo-parameter', () => {
  let adminToken: string;
  let projectId: string;
  let otherProjectId: string;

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
      createOtherProject: true,
      createNoPermUser: false,
    });
    adminToken = setup.adminToken;
    projectId = setup.projectId;
    otherProjectId = setup.otherProjectId as string;
  });

  const deployedResource = async (args: { project: string; name: string }) => {
    const created = await client()
      .post('/api/v1/formations')
      .send({ project_id: args.project, name: args.name, template });
    expect(created.status).toBe(201);
    const policyId = created.body.resources.find(
      (resource: { logical_id: string }) => {
        return resource.logical_id === 'ToolPolicy';
      }
    ).physical_resource_id;
    const policy = await client().get(`/api/v1/policies/${policyId}`);
    return policy.body.document.statement[0].resource;
  };

  test('one template deploys into two projects, each naming its own', async () => {
    expect(
      await deployedResource({ project: projectId, name: 'pseudo-two-a' })
    ).toEqual([`srn:project/${projectId}/tool/*`]);
    expect(
      await deployedResource({ project: otherProjectId, name: 'pseudo-two-b' })
    ).toEqual([`srn:project/${otherProjectId}/tool/*`]);
  });

  test('every pseudo-parameter resolves at plan', async () => {
    const expected: Record<string, string> = { ProjectId: projectId };
    expect([...PSEUDO_PARAMETER_NAMES].sort()).toEqual(
      Object.keys(expected).sort()
    );
    for (const [name, value] of Object.entries(expected)) {
      const res = await client()
        .post('/api/v1/formations/plan')
        .send({
          project_id: projectId,
          template: {
            resources: {
              ToolPolicy: {
                type: 'policy',
                properties: {
                  document: {
                    statement: [
                      {
                        effect: 'Allow',
                        action: ['tools:CallTool'],
                        resource: [{ sub: `srn:project/\${${name}}/tool/*` }],
                      },
                    ],
                  },
                },
              },
            },
          },
        });
      expect(res.status).toBe(200);
      expect(
        res.body.changes[0].diff.desired.document.statement[0].resource
      ).toEqual([`srn:project/${value}/tool/*`]);
    }
  });

  test.each([...PSEUDO_PARAMETER_NAMES])(
    'a template declaring %s is refused, naming it',
    async (name) => {
      const res = await client()
        .post('/api/v1/formations/validate')
        .send({
          template: {
            parameters: { [name]: { type: 'string', default: 'x' } },
            resources: template.resources,
          },
        });

      expect(res.status).toBe(200);
      expect(res.body.valid).toBe(false);
      expect(res.body.errors).toEqual([
        {
          path: `parameters.${name}`,
          message: expect.stringContaining(`'${name}' is a reserved`),
        },
      ]);
    }
  );

  test('a create declaring ProjectId is refused', async () => {
    const res = await client()
      .post('/api/v1/formations')
      .send({
        project_id: projectId,
        name: 'pseudo-declared',
        template: {
          parameters: { ProjectId: { type: 'string', default: projectId } },
          resources: template.resources,
        },
      });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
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
