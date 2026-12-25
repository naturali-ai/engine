import {
  registerFormationResourceTypes,
  unregisterFormationResourceTypes,
} from 'src/lib/formationsRegistry';

import {
  type FakeFormationHandler,
  startFakeFormationHandler,
} from '../../fixtures/formationHandler';
import { authenticatedTestClient, loginAs, testClient } from '../../testClient';

/**
 * An update asks a resource's update action only when it writes the resource,
 * and a plan reports exactly what the update would refuse.
 */

type Resources = Record<
  string,
  {
    type: string;
    properties: Record<string, unknown>;
    deletion_policy?: string;
  }
>;

let handler: FakeFormationHandler;
let adminToken: string;
let projectId: string;
let counter = 0;

/** Everything a deploy needs except the `denied` actions. */
const deployerDenied = async (denied: string[]): Promise<string> => {
  counter += 1;
  const username = `unchanged-${String(counter)}`;
  const admin = authenticatedTestClient(adminToken);
  const user = await admin
    .post('/api/v1/users')
    .send({ username, password: 'deploypass' });
  const policy = await admin.post('/api/v1/policies').send({
    document: {
      statement: [
        { effect: 'Allow', action: ['*'] },
        { effect: 'Deny', action: denied },
      ],
    },
  });
  expect(policy.status).toBe(201);
  await admin
    .put(`/api/v1/users/${user.body.id}/policies`)
    .send({ policy_ids: [policy.body.id] });
  return loginAs(username, 'deploypass');
};

const deployed = async (resources: Resources): Promise<string> => {
  counter += 1;
  const res = await authenticatedTestClient(adminToken)
    .post('/api/v1/formations')
    .send({
      project_id: projectId,
      name: `unchanged-stack-${String(counter)}`,
      template: { resources },
    });
  expect(res.status).toBe(201);
  expect(res.body.error).toBeNull();
  expect(res.body.status).toBe('active');
  return res.body.id;
};

const planAndUpdate = async (args: {
  token: string;
  formationId: string;
  resources: Resources;
}) => {
  const client = authenticatedTestClient(args.token);
  const template = { resources: args.resources };
  const plan = await client.post('/api/v1/formations/plan').send({
    project_id: projectId,
    formation_id: args.formationId,
    template,
  });
  expect(plan.status).toBe(200);
  const update = await client
    .put(`/api/v1/formations/${args.formationId}`)
    .send({ template });
  return { unauthorized: plan.body.unauthorized_actions, update };
};

const physicalIdOf = async (args: {
  formationId: string;
  logicalId: string;
}): Promise<string> => {
  const res = await authenticatedTestClient(adminToken).get(
    `/api/v1/formations/${args.formationId}`
  );
  return res.body.resources.find((resource: { logical_id: string }) => {
    return resource.logical_id === args.logicalId;
  }).physical_resource_id;
};

const policy = (action: string, resource?: unknown): Resources[string] => {
  return {
    type: 'policy',
    properties: {
      document: {
        statement: [
          {
            effect: 'Allow',
            action: [action],
            ...(resource ? { resource: [resource] } : {}),
          },
        ],
      },
    },
  };
};

const store = (
  name: string,
  properties: Record<string, unknown> = {}
): Resources[string] => {
  return { type: 'memory_store', properties: { name, ...properties } };
};

const channel = (kind: string): Resources[string] => {
  return { type: 'test_channel', properties: { name: 'Chan', kind } };
};

beforeAll(async () => {
  handler = await startFakeFormationHandler();
  await testClient
    .post('/api/v1/users/bootstrap')
    .send({ username: 'unchangedadmin', password: 'supersecret' });
  adminToken = await loginAs('unchangedadmin', 'supersecret');
  const project = await authenticatedTestClient(adminToken)
    .post('/api/v1/projects')
    .send({ name: 'Unchanged Authorization Project' });
  projectId = project.body.id;
});

afterAll(async () => {
  await handler.close();
});

describe('an update asks only for the resources it writes', () => {
  let token: string;

  beforeAll(async () => {
    token = await deployerDenied(['policies:UpdatePolicy']);
  });

  test('an unchanged policy needs no action while its siblings change', async () => {
    const formationId = await deployed({
      Access: policy('memories:*'),
      Store: store('before'),
    });

    const { unauthorized, update } = await planAndUpdate({
      token,
      formationId,
      resources: {
        Access: policy('memories:*'),
        Store: store('after'),
        Added: store('added'),
      },
    });

    expect(unauthorized).toBeUndefined();
    expect(update.status).toBe(200);
    expect(update.body.status).toBe('active');
    const updated = await authenticatedTestClient(adminToken).get(
      `/api/v1/memory-stores/${await physicalIdOf({ formationId, logicalId: 'Store' })}`
    );
    expect(updated.body.name).toBe('after');
  });

  test('an unchanged policy naming a sibling by srn needs no action', async () => {
    const resources = {
      Store: store('named'),
      Access: policy('memories:*', { srn: 'Store' }),
    };
    const formationId = await deployed(resources);

    const { unauthorized, update } = await planAndUpdate({
      token,
      formationId,
      resources: { ...resources, Store: store('renamed') },
    });

    expect(unauthorized).toBeUndefined();
    expect(update.status).toBe(200);
    expect(update.body.status).toBe('active');
  });

  test('a changed policy is refused and nothing is applied', async () => {
    const formationId = await deployed({
      Access: policy('memories:*'),
      Store: store('kept'),
    });

    const { unauthorized, update } = await planAndUpdate({
      token,
      formationId,
      resources: { Access: policy('files:*'), Store: store('changed') },
    });

    const refused = [
      {
        logical_id: 'Access',
        resource_type: 'policy',
        action: 'policies:UpdatePolicy',
      },
    ];
    expect(unauthorized).toEqual(refused);
    expect(update.status).toBe(403);
    expect(update.body.error.meta.denied_actions).toEqual(refused);
    const admin = authenticatedTestClient(adminToken);
    const access = await admin.get(
      `/api/v1/policies/${await physicalIdOf({ formationId, logicalId: 'Access' })}`
    );
    expect(access.body.document.statement[0].action).toEqual(['memories:*']);
    const kept = await admin.get(
      `/api/v1/memory-stores/${await physicalIdOf({ formationId, logicalId: 'Store' })}`
    );
    expect(kept.body.name).toBe('kept');
  });

  test('a policy naming a resource the deploy creates is refused', async () => {
    const formationId = await deployed({ Access: policy('memories:*') });

    const { unauthorized, update } = await planAndUpdate({
      token,
      formationId,
      resources: {
        Access: policy('memories:*', { srn: 'Added' }),
        Added: store('created-first'),
      },
    });

    expect(unauthorized).toHaveLength(1);
    expect(update.status).toBe(403);
  });

  test('a change of deletion_policy alone is refused', async () => {
    const formationId = await deployed({ Access: policy('memories:*') });

    const { unauthorized, update } = await planAndUpdate({
      token,
      formationId,
      resources: {
        Access: { ...policy('memories:*'), deletion_policy: 'retain' },
      },
    });

    expect(unauthorized).toHaveLength(1);
    expect(update.status).toBe(403);
  });
});

test('an unchanged document at a path needs no action, a moved one does', async () => {
  const token = await deployerDenied(['documents:UpdateDocument']);
  const documentAt = (path: string): Resources => {
    return { Doc: { type: 'document', properties: { content: 'a', path } } };
  };
  const formationId = await deployed(documentAt('/kept/a.txt'));

  const same = await planAndUpdate({
    token,
    formationId,
    resources: documentAt('/kept/a.txt'),
  });
  expect(same.unauthorized).toBeUndefined();
  expect(same.update.status).toBe(200);

  const moved = await planAndUpdate({
    token,
    formationId,
    resources: documentAt('/moved/a.txt'),
  });
  expect(moved.unauthorized).not.toHaveLength(0);
  expect(moved.update.status).toBe(403);
});

test('an unchanged resource still needs the action on what it names', async () => {
  const token = await deployerDenied(['secrets:UseSecret']);
  const secret = await authenticatedTestClient(adminToken)
    .post('/api/v1/secrets')
    .send({ project_id: projectId, name: 'unchanged-secret', value: 'sk-x' });
  const resources: Resources = {
    Provider: {
      type: 'ai_provider',
      properties: {
        name: 'unchanged-provider',
        provider: 'openai',
        default_model: 'gpt-4o',
        base_url: 'https://api.openai.com/v1',
        secret_id: secret.body.id,
      },
    },
  };
  const formationId = await deployed(resources);

  const { unauthorized, update } = await planAndUpdate({
    token,
    formationId,
    resources,
  });

  expect(unauthorized).toEqual([
    {
      logical_id: 'Provider',
      resource_type: 'ai_provider',
      action: 'secrets:UseSecret',
    },
  ]);
  expect(update.status).toBe(403);
});

describe('a value read from a registered type', () => {
  let token: string;

  beforeAll(async () => {
    token = await deployerDenied(['memories:UpdateMemoryStore']);
  });

  beforeEach(() => {
    handler.reset();
    registerFormationResourceTypes({
      registrations: [
        handler.registration({
          capabilities: ['read'],
          attributes: ['callback'],
        }),
      ],
    });
    handler.replies.create = {
      status: 200,
      body: { physical_resource_id: 'chn_1' },
    };
  });

  afterEach(() => {
    unregisterFormationResourceTypes({ names: ['test_channel'] });
  });

  const reading = (kind: string, description: unknown): Resources => {
    return { Chan: channel(kind), Store: store('reader', { description }) };
  };

  const callbackIs = (callback: () => string) => {
    handler.replies.read = () => {
      return {
        status: 200,
        body: {
          properties: { name: 'Chan', kind: 'x' },
          outputs: { callback: callback() },
        },
      };
    };
  };

  test('is refused when the deploy may replace what it reads', async () => {
    const description = { sub: 'on ${Chan}' };
    const formationId = await deployed(reading('x', description));

    const same = await planAndUpdate({
      token,
      formationId,
      resources: reading('x', description),
    });
    expect(same.unauthorized).toBeUndefined();
    expect(same.update.status).toBe(200);

    const replacing = await planAndUpdate({
      token,
      formationId,
      resources: reading('y', description),
    });
    expect(replacing.unauthorized).toHaveLength(1);
    expect(replacing.update.status).toBe(403);
  });

  test('is refused when the attribute it reads cannot be resolved', async () => {
    const description = { ref_attr: 'Chan.callback' };
    callbackIs(() => {
      return 'first';
    });
    const formationId = await deployed(reading('x', description));
    handler.replies.read = { status: 200, body: { properties: {} } };

    const { unauthorized, update } = await planAndUpdate({
      token,
      formationId,
      resources: reading('x', description),
    });

    expect(unauthorized).toHaveLength(1);
    expect(update.status).toBe(403);
  });

  test('is asked by the apply when it changes after the check', async () => {
    const description = { ref_attr: 'Chan.callback' };
    callbackIs(() => {
      return 'first';
    });
    const formationId = await deployed(reading('x', description));

    let reads = 0;
    callbackIs(() => {
      reads += 1;
      return reads === 1 ? 'first' : 'second';
    });
    const res = await authenticatedTestClient(token)
      .put(`/api/v1/formations/${formationId}`)
      .send({ template: { resources: reading('x', description) } });

    expect(reads).toBeGreaterThan(1);
    expect(res.body.status).toBe('failed');
    expect(res.body.error.code).toBe('FORBIDDEN');
    const kept = await authenticatedTestClient(adminToken).get(
      `/api/v1/memory-stores/${await physicalIdOf({ formationId, logicalId: 'Store' })}`
    );
    expect(kept.body.description).toBe('first');
  });
});
