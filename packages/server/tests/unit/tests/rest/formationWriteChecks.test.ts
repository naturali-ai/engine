import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient } from '../../testClient';

// A value a resource's create refuses for its shape is refused at validate and
// plan, with the create's message, rather than first at deploy.

let adminToken: string;
let projectId: string;

beforeAll(async () => {
  const setup = await setupProjectWithUsers({
    prefix: 'fmwrite',
    policyActions: [],
    createNoPermUser: false,
  });
  adminToken = setup.adminToken;
  projectId = setup.projectId;
});

const one = (type: string, properties: Record<string, unknown>) => {
  return { resources: { Res: { type, properties } } };
};

const validate = async (template: unknown) => {
  const res = await authenticatedTestClient(adminToken)
    .post('/api/v1/formations/validate')
    .send({ template });
  expect(res.status).toBe(200);
  return res.body as {
    valid: boolean;
    errors: { path: string; message: string }[];
  };
};

const at = (field: string) => {
  return `resources.Res.properties.${field}`;
};

const REFUSED: Array<{
  type: string;
  properties: Record<string, unknown>;
  field: string;
  message: RegExp;
}> = [
  {
    type: 'agent',
    properties: {
      name: 'Runs as itself',
      ai_provider_id: 'aip_declared',
      run_as: 'agent',
      policy_ids: [],
    },
    field: 'run_as',
    message: /needs a non-empty `policy_ids`/,
  },
  {
    type: 'ai_provider',
    properties: {
      name: 'Aliases only',
      provider: 'openai',
      default_model: 'gpt-4o',
      model_aliases: { fast: 'gpt-4o-mini' },
      model_aliases_only: true,
    },
    field: 'default_model',
    message: /does not serve 'gpt-4o'/,
  },
  {
    type: 'chat',
    properties: { name: 'Unbound model', model: 'gpt-4o' },
    field: 'model',
    message: /model requires an ai_provider_id/,
  },
  {
    type: 'dataset_item',
    properties: { dataset_id: 'ds_declared', input: [] },
    field: 'input',
    message: /input must be a non-empty array/,
  },
  {
    type: 'eval',
    properties: {
      name: 'Ungrouped',
      agent_id: 'agt_declared',
      dataset_id: 'ds_declared',
      scorers: [{ type: 'exact_match' }],
      policy_ids: [],
      evidence: { required_groups: ['north'] },
    },
    field: 'evidence',
    message: /required_groups needs group_by/,
  },
  {
    type: 'file',
    properties: { prefix: '/.system/reports', filename: 'f.txt' },
    field: 'prefix',
    message: /is reserved for platform-written files/,
  },
  {
    type: 'orchestration',
    properties: {
      name: 'Dangling edge',
      nodes: [{ id: 'a', type: 'agent', agent_id: 'agt_declared' }],
      edges: [{ from: 'a', to: 'nowhere' }],
    },
    field: 'nodes',
    message: /unknown node 'nowhere'/,
  },
  {
    type: 'price',
    properties: {
      provider: 'openai',
      model: 'gpt-4o',
      component: 'output_tokens',
      unit: 'token',
      unit_price: -1,
    },
    field: 'unit_price',
    message: /unit_price must be a non-negative number/,
  },
  {
    type: 'quota',
    properties: {
      scope: 'project',
      metric: 'storage_bytes',
      window: 'calendar_month',
      limit: 5,
    },
    field: 'scope',
    message: /window must be "current" for metric "storage_bytes"/,
  },
  {
    type: 'webhook',
    properties: {
      name: 'Not http',
      url: 'ftp://example.com/hook',
      events: ['*'],
      policy_ids: [],
    },
    field: 'url',
    message: /url must use http or https/,
  },
  {
    type: 'workflow',
    properties: {
      name: 'Dangling transition',
      states: [{ name: 'open', initial: true }],
      transitions: [{ name: 'close', from: ['open'], to: 'missing' }],
    },
    field: 'states',
    message: /unknown to-state 'missing'/,
  },
];

describe('POST /api/v1/formations/validate — a value its create refuses', () => {
  test.each(REFUSED)(
    'a $type is refused on $field',
    async ({ type, properties, field, message }) => {
      const body = await validate(one(type, properties));

      expect(body.valid).toBe(false);
      expect(body.errors).toEqual([
        { path: at(field), message: expect.stringMatching(message) },
      ]);
    }
  );

  test('a field holding a param is checked once it resolves', async () => {
    const body = await validate({
      parameters: { HookUrl: { type: 'string' } },
      ...one('webhook', {
        name: 'Resolved later',
        url: { param: 'HookUrl' },
        events: ['*'],
        policy_ids: [],
      }),
    });

    expect(body.errors).toEqual([]);
  });
});

describe('POST /api/v1/formations/plan — a value its create refuses', () => {
  test('is refused with the validation error', async () => {
    const res = await authenticatedTestClient(adminToken)
      .post('/api/v1/formations/plan')
      .send({
        project_id: projectId,
        template: one('webhook', {
          name: 'Not http',
          url: 'ftp://example.com/hook',
          events: ['*'],
          policy_ids: [],
        }),
      });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    expect(res.body.error.meta.details).toEqual([
      { path: at('url'), message: expect.stringMatching(/http or https/) },
    ]);
  });
});

describe('POST /api/v1/formations — a value its create refuses', () => {
  test('is refused by the deploy with the error validate gives', async () => {
    const template = one('file', {
      prefix: '/.system/reports',
      filename: 'f.txt',
    });
    const validated = await validate(template);

    const res = await authenticatedTestClient(adminToken)
      .post('/api/v1/formations')
      .send({ project_id: projectId, name: 'refused-file', template });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    expect(res.body.error.meta.details).toEqual(validated.errors);
  });
});
