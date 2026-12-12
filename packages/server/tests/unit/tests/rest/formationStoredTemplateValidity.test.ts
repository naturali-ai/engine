import { db } from 'src/db';

import {
  type FormationModuleFixtures,
  setupFormationModuleFixtures,
  templateOf,
} from '../../fixtures/formationModules';
import { authenticatedTestClient } from '../../testClient';

// A release can tighten a declarable schema under a deployed formation: its
// stored template then no longer validates, and a read or a plan says so
// before any apply does.

let fx: FormationModuleFixtures;

const chatTemplate = () => {
  return templateOf('chat', {
    ai_provider_id: fx.aiProviderId,
    name: 'Stored chat',
    model: 'gpt-4o',
  });
};

const client = () => {
  return authenticatedTestClient(fx.adminToken);
};

/** A deployed formation whose stored template a later schema refuses. */
const deployRefusedLater = async (name: string): Promise<string> => {
  const created = await client()
    .post('/api/v1/formations')
    .send({ project_id: fx.projectId, name, template: chatTemplate() });
  expect(created.status).toBe(201);

  const stale = chatTemplate();
  stale.resources.Res.properties.retired_field = 'kept';
  await db.Formation.update(
    { template: stale },
    { where: { publicId: created.body.id } }
  );
  return created.body.id;
};

const staleErrors = [
  expect.objectContaining({
    path: expect.stringContaining('resources.Res.properties'),
    message: expect.stringContaining('retired_field'),
  }),
];

beforeAll(async () => {
  fx = await setupFormationModuleFixtures({ prefix: 'fmstale' });
});

describe('a stored template a later release refuses', () => {
  test('get-formation reports it in template_errors', async () => {
    const id = await deployRefusedLater('stale-read');

    const res = await client().get(`/api/v1/formations/${id}`);

    expect(res.status).toBe(200);
    expect(res.body.template_errors).toEqual(staleErrors);
  });

  test('plan-formation reports it in deployed_template_errors', async () => {
    const id = await deployRefusedLater('stale-plan');

    const res = await client().post('/api/v1/formations/plan').send({
      project_id: fx.projectId,
      formation_id: id,
      template: chatTemplate(),
    });

    expect(res.status).toBe(200);
    expect(res.body.deployed_template_errors).toEqual(staleErrors);
  });

  test('a reserved tool_context key is reported, not refused', async () => {
    const prefixEnv = 'NATURALI_ENGINE_RESERVED_TOOL_CONTEXT_PREFIX';
    const previous = process.env[prefixEnv];
    process.env[prefixEnv] = 'plat_';
    try {
      const created = await client().post('/api/v1/formations').send({
        project_id: fx.projectId,
        name: 'stale-reserved',
        template: chatTemplate(),
      });
      expect(created.status).toBe(201);
      await db.Formation.update(
        {
          template: {
            resources: {
              MySession: {
                type: 'session',
                properties: {
                  agent_id: 'agt_unknown',
                  tool_context: { Plat_Tenant: 'forged' },
                },
              },
            },
          },
        },
        { where: { publicId: created.body.id } }
      );

      const res = await client().get(`/api/v1/formations/${created.body.id}`);

      expect(res.status).toBe(200);
      expect(res.body.template_errors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: 'resources.MySession.properties.tool_context',
            message: expect.stringContaining('Plat_Tenant'),
          }),
        ])
      );
    } finally {
      if (previous === undefined) delete process.env[prefixEnv];
      else process.env[prefixEnv] = previous;
    }
  });

  test('a stored template that validates carries neither field', async () => {
    const created = await client().post('/api/v1/formations').send({
      project_id: fx.projectId,
      name: 'still-valid',
      template: chatTemplate(),
    });
    expect(created.status).toBe(201);
    expect(created.body).not.toHaveProperty('template_errors');

    const read = await client().get(`/api/v1/formations/${created.body.id}`);
    expect(read.body).not.toHaveProperty('template_errors');

    const plan = await client().post('/api/v1/formations/plan').send({
      project_id: fx.projectId,
      formation_id: created.body.id,
      template: chatTemplate(),
    });
    expect(plan.status).toBe(200);
    expect(plan.body).not.toHaveProperty('deployed_template_errors');
  });
});
