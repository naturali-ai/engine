import {
  parseIamRegistrationConfig,
  registerIamRegistrations,
  unregisterIamRegistrations,
} from 'src/lib/iamRegistrations';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient, testClient } from '../../testClient';

const TYPES = [{ type: 'relay', parents: ['project'], tagged: true }];

const RELAYS = {
  module: 'relays',
  resource_types: ['relay'],
  actions: [
    { action: 'relays:CreateRelay', description: 'Create a relay' },
    { action: 'relays:GetRelay', description: 'Get a relay' },
  ],
};

const PRODUCTS = [
  {
    module: 'devanity',
    resource_types: ['task', 'workflow', 'project'],
    actions: [{ action: 'devanity:AnswerDecision' }],
  },
  {
    module: 'experts',
    resource_types: ['project', 'formation'],
    actions: [{ action: 'experts:CreateExpert' }],
  },
];

describe('POST /api/v1/iam/check', () => {
  let adminToken: string;
  let projectId: string;
  let otherProjectId: string;
  let noPermToken: string;

  const createPolicy = async (statement: unknown[]) => {
    const res = await authenticatedTestClient(adminToken)
      .post('/api/v1/policies')
      .send({ document: { statement } });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const mintKey = async (args: { policyIds: string[]; project?: string }) => {
    const res = await authenticatedTestClient(adminToken)
      .post('/api/v1/api-keys')
      .send({
        name: 'Check Key',
        project_id: args.project ?? projectId,
        policy_ids: args.policyIds,
      });
    expect(res.status).toBe(201);
    return res.body.key as string;
  };

  const check = (token: string, body: Record<string, unknown>) => {
    return authenticatedTestClient(token).post('/api/v1/iam/check').send(body);
  };

  beforeAll(async () => {
    registerIamRegistrations({
      registrations: parseIamRegistrationConfig({
        config: { types: TYPES, modules: [RELAYS, ...PRODUCTS] },
        source: 'test',
      }),
    });
    const setup = await setupProjectWithUsers({
      prefix: 'iamcheck',
      policyActions: ['*'],
      createOtherProject: true,
    });
    adminToken = setup.adminToken;
    projectId = setup.projectId;
    otherProjectId = setup.otherProjectId!;
    noPermToken = setup.noPermToken!;
  });

  afterAll(() => {
    unregisterIamRegistrations({
      modules: ['relays', 'devanity', 'experts'],
      types: ['relay'],
    });
  });

  test('a policy may name a registered action', async () => {
    await createPolicy([
      { effect: 'Allow', action: ['relays:GetRelay', 'relays:*'] },
    ]);
  });

  test('allowed is true when the caller policies allow the action', async () => {
    const policyId = await createPolicy([
      {
        effect: 'Allow',
        action: ['relays:GetRelay'],
        resource: [`srn:project/${projectId}/relay/ch_1`],
      },
    ]);
    const key = await mintKey({ policyIds: [policyId] });

    const res = await check(key, {
      action: 'relays:GetRelay',
      resource: `srn:project/${projectId}/relay/ch_1`,
    });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ allowed: true });
  });

  test('a denial is 200 with allowed false, never 403', async () => {
    const policyId = await createPolicy([
      {
        effect: 'Allow',
        action: ['relays:GetRelay'],
        resource: [`srn:project/${projectId}/relay/ch_1`],
      },
    ]);
    const key = await mintKey({ policyIds: [policyId] });

    const otherRelay = await check(key, {
      action: 'relays:GetRelay',
      resource: `srn:project/${projectId}/relay/ch_2`,
    });
    const otherAction = await check(key, {
      action: 'relays:CreateRelay',
      resource: `srn:project/${projectId}/relay`,
    });

    expect(otherRelay.status).toBe(200);
    expect(otherRelay.body).toEqual({ allowed: false });
    expect(otherAction.status).toBe(200);
    expect(otherAction.body).toEqual({ allowed: false });
  });

  // A resource a deployment stores performs runtime actions later, so its
  // writer is asked whether they may perform each one.
  test('evaluates any built-in action on a resource type its module checks', async () => {
    const policyId = await createPolicy([
      {
        effect: 'Allow',
        action: ['agents:DeleteAgent', 'secrets:UseSecret'],
        resource: [
          `srn:project/${projectId}/agent/agt_1`,
          `srn:project/${projectId}/secret/sec_1`,
        ],
      },
    ]);
    const key = await mintKey({ policyIds: [policyId] });

    const answers = await Promise.all(
      [
        ['agents:DeleteAgent', `srn:project/${projectId}/agent/agt_1`],
        ['agents:DeleteAgent', `srn:project/${projectId}/agent/agt_2`],
        [
          'agents:CreateAgentGeneration',
          `srn:project/${projectId}/agent/agt_1`,
        ],
        ['secrets:UseSecret', `srn:project/${projectId}/secret/sec_1`],
        ['secrets:GetSecret', `srn:project/${projectId}/secret/sec_1`],
        [
          'ai-providers:GetAiProvider',
          `srn:project/${projectId}/ai_provider/aip_1`,
        ],
      ].map(([action, resource]) => {
        return check(key, { action, resource });
      })
    );

    expect(
      answers.map((res) => {
        return [res.status, res.body.allowed];
      })
    ).toEqual([
      [200, true],
      [200, false],
      [200, false],
      [200, true],
      [200, false],
      [200, false],
    ]);
  });

  test("a product's action on a platform type is allowed on the task its policy names and denied on another", async () => {
    const decision = (taskId: string) => {
      return `srn:project/${projectId}/workflow/wf_decisions/task/${taskId}`;
    };
    const policyId = await createPolicy([
      {
        effect: 'Allow',
        action: ['devanity:AnswerDecision'],
        resource: [decision('task_1')],
      },
    ]);
    const key = await mintKey({ policyIds: [policyId] });

    const answers = await Promise.all(
      [
        { action: 'devanity:AnswerDecision', resource: decision('task_1') },
        { action: 'devanity:AnswerDecision', resource: decision('task_2') },
        {
          action: 'experts:CreateExpert',
          resource: `srn:project/${projectId}`,
        },
      ].map((body) => {
        return check(key, body);
      })
    );

    expect(
      answers.map((res) => {
        return [res.status, res.body.allowed];
      })
    ).toEqual([
      [200, true],
      [200, false],
      [200, false],
    ]);
  });

  test("a product's unregistered action is refused, never allowed", async () => {
    const res = await check(adminToken, {
      action: 'devanity:CloseDecision',
      resource: `srn:project/${projectId}/workflow/wf_decisions/task/task_1`,
    });

    expect(res.status).toBe(400);
    expect(res.body.allowed).toBeUndefined();
  });

  test("evaluates an untyped module's action on the whole project", async () => {
    const policyId = await createPolicy([
      {
        effect: 'Allow',
        action: ['projects:GetProject'],
        resource: [`srn:project/${projectId}`],
      },
    ]);
    const key = await mintKey({ policyIds: [policyId] });

    const answers = await Promise.all(
      ['projects:GetProject', 'projects:UpdateProject'].map((action) => {
        return check(key, { action, resource: `srn:project/${projectId}` });
      })
    );

    expect(
      answers.map((res) => {
        return [res.status, res.body.allowed];
      })
    ).toEqual([
      [200, true],
      [200, false],
    ]);
  });

  test('a caller with no policies is denied', async () => {
    const res = await check(noPermToken, {
      action: 'relays:GetRelay',
      resource: `srn:project/${projectId}/relay/ch_1`,
    });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ allowed: false });
  });

  test('a tag condition reads context.tags', async () => {
    const policyId = await createPolicy([
      {
        effect: 'Allow',
        action: ['relays:GetRelay'],
        condition: { StringEquals: { 'iam:ResourceTag/team': 'red' } },
      },
    ]);
    const key = await mintKey({ policyIds: [policyId] });
    const resource = `srn:project/${projectId}/relay/ch_1`;

    const red = await check(key, {
      action: 'relays:GetRelay',
      resource,
      context: { tags: [{ team: 'red' }] },
    });
    const blue = await check(key, {
      action: 'relays:GetRelay',
      resource,
      context: { tags: [{ team: 'blue' }] },
    });
    const untagged = await check(key, {
      action: 'relays:GetRelay',
      resource,
    });

    expect(red.body).toEqual({ allowed: true });
    expect(blue.body).toEqual({ allowed: false });
    expect(untagged.body).toEqual({ allowed: false });
  });

  test('a Deny wins over an Allow', async () => {
    const policyId = await createPolicy([
      { effect: 'Allow', action: ['relays:*'] },
      {
        effect: 'Deny',
        action: ['relays:GetRelay'],
        resource: [`srn:project/${projectId}/relay/ch_secret`],
      },
    ]);
    const key = await mintKey({ policyIds: [policyId] });

    const res = await check(key, {
      action: 'relays:GetRelay',
      resource: `srn:project/${projectId}/relay/ch_secret`,
    });

    expect(res.body).toEqual({ allowed: false });
  });

  test('a project-scoped key is denied in another project', async () => {
    const policyId = await createPolicy([
      { effect: 'Allow', action: ['relays:*'] },
    ]);
    const key = await mintKey({ policyIds: [policyId] });

    const own = await check(key, {
      action: 'relays:GetRelay',
      resource: `srn:project/${projectId}/relay/ch_1`,
    });
    const other = await check(key, {
      action: 'relays:GetRelay',
      resource: `srn:project/${otherProjectId}/relay/ch_1`,
    });

    expect(own.body).toEqual({ allowed: true });
    expect(other.status).toBe(200);
    expect(other.body).toEqual({ allowed: false });
  });

  test('an admin is allowed', async () => {
    const res = await check(adminToken, {
      action: 'relays:CreateRelay',
      resource: `srn:project/${projectId}/relay`,
    });

    expect(res.body).toEqual({ allowed: true });
  });

  test('records no audit entry, since nothing was performed', async () => {
    const res = await check(adminToken, {
      action: 'relays:GetRelay',
      resource: `srn:project/${projectId}/relay/ch_audit`,
    });
    expect(res.status).toBe(200);

    const entries = await authenticatedTestClient(adminToken)
      .get('/api/v1/audit-log')
      .query({ action: 'relays:GetRelay' });

    expect(entries.status).toBe(200);
    expect(entries.body.data).toEqual([]);
  });

  test('returns 401 without a credential', async () => {
    const res = await testClient.post('/api/v1/iam/check').send({
      action: 'relays:GetRelay',
      resource: `srn:project/${projectId}/relay/ch_1`,
    });

    expect(res.status).toBe(401);
  });

  describe('returns 400', () => {
    const invalid: Array<[string, () => Record<string, unknown>]> = [
      [
        'a missing action',
        () => {
          return { resource: `srn:project/${projectId}/relay/ch_1` };
        },
      ],
      [
        'an action no deployment registered',
        () => {
          return {
            action: 'relays:DeleteEverything',
            resource: `srn:project/${projectId}/relay/ch_1`,
          };
        },
      ],
      [
        'an action no built-in module performs',
        () => {
          return {
            action: 'agents:DeleteEverything',
            resource: `srn:project/${projectId}/agent/agt_1`,
          };
        },
      ],
      [
        'a built-in action on a resource type its module does not check',
        () => {
          return {
            action: 'agents:DeleteAgent',
            resource: `srn:project/${projectId}/tool/tool_1`,
          };
        },
      ],
      [
        'a built-in action checked on no typed resource',
        () => {
          return {
            action: 'projects:UpdateProject',
            resource: `srn:project/${projectId}/project/${projectId}`,
          };
        },
      ],
      [
        'a typed action on the whole project',
        () => {
          return {
            action: 'agents:GetAgent',
            resource: `srn:project/${projectId}`,
          };
        },
      ],
      [
        'an admin-gated action on the whole project',
        () => {
          return {
            action: 'users:GetUser',
            resource: `srn:project/${projectId}`,
          };
        },
      ],
      [
        'an id under no resource type',
        () => {
          return {
            action: 'projects:GetProject',
            resource: `srn:project/${projectId}/*/prj_1`,
          };
        },
      ],
      [
        'tags on the whole project',
        () => {
          return {
            action: 'projects:GetProject',
            resource: `srn:project/${projectId}`,
            context: { tags: [{ team: 'a' }] },
          };
        },
      ],
      [
        'a wildcard action',
        () => {
          return {
            action: 'relays:*',
            resource: `srn:project/${projectId}/relay/ch_1`,
          };
        },
      ],
      [
        'a missing resource',
        () => {
          return { action: 'relays:GetRelay' };
        },
      ],
      [
        'a resource that is not an SRN',
        () => {
          return { action: 'relays:GetRelay', resource: '*' };
        },
      ],
      [
        'a wildcard project',
        () => {
          return {
            action: 'relays:GetRelay',
            resource: 'srn:project/*/relay/ch_1',
          };
        },
      ],
      [
        'an unregistered type in a step above the leaf',
        () => {
          return {
            action: 'relays:GetRelay',
            resource: `srn:project/${projectId}/bogus/b_1/relay/ch_1`,
          };
        },
      ],
      [
        'a step under a parent the registry does not place it under',
        () => {
          return {
            action: 'relays:GetRelay',
            resource: `srn:project/${projectId}/agent/agt_1/relay/ch_1`,
          };
        },
      ],
      [
        'a resource type the action module does not register',
        () => {
          return {
            action: 'relays:GetRelay',
            resource: `srn:project/${projectId}/secret/sec_1`,
          };
        },
      ],
      [
        'tags that are not strings',
        () => {
          return {
            action: 'relays:GetRelay',
            resource: `srn:project/${projectId}/relay/ch_1`,
            context: { tags: [{ team: 1 }] },
          };
        },
      ],
      [
        'a tag bag for a node that carries none',
        () => {
          return {
            action: 'agents:GetAgent',
            resource: `srn:project/${projectId}/agent/agt_1`,
            context: { tags: [{ team: 'a' }] },
          };
        },
      ],
      [
        'tags that are not one bag per tagged node',
        () => {
          return {
            action: 'relays:GetRelay',
            resource: `srn:project/${projectId}/relay/ch_1`,
            context: { tags: { team: 'a' } },
          };
        },
      ],
      [
        'an unknown context key',
        () => {
          return {
            action: 'relays:GetRelay',
            resource: `srn:project/${projectId}/relay/ch_1`,
            context: { actor_id: 'act_1' },
          };
        },
      ],
    ];

    test.each(invalid)('for %s', async (_label, body) => {
      const res = await check(adminToken, body());

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('for a tag bag per node that miscounts the tagged nodes, naming them', async () => {
      const res = await check(adminToken, {
        action: 'relays:GetRelay',
        resource: `srn:project/${projectId}/relay/ch_1`,
        context: { tags: [{ team: 'a' }, { team: 'b' }] },
      });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expect(res.body.error.message).toBe(
        'context.tags holds one bag per tagged node of the resource, root first: 1 here (relay)'
      );
    });
  });
});
