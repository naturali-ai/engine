import { parseFormationResourceTypeConfig } from 'src/lib/formationResourceTypeConfig';
import {
  registerFormationResourceTypes,
  unregisterFormationResourceTypes,
} from 'src/lib/formationsRegistry';

import {
  createAllowAllPolicy,
  setupProjectWithUsers,
} from '../../fixtures/bootstrap';
import {
  type FakeFormationHandler,
  startFakeFormationHandler,
  TEST_CHANNEL_ACTIONS,
} from '../../fixtures/formationHandler';
import { ledgerClient } from '../../fixtures/ledgers';
import { authenticatedTestClient, loginAs } from '../../testClient';

/**
 * An action a resource carries is checked on a name the registry places: a
 * nested resource under its parent, with the action keys its own route sends,
 * and an id no name can hold refused or checked on the collection.
 */

const TRANSFER = 'ledgers:CreateLedgerTransfer';

type Statement = {
  effect: 'Allow' | 'Deny';
  action: string[];
  resource?: string[];
  condition?: Record<string, Record<string, string>>;
};

let handler: FakeFormationHandler;
let adminToken: string;
let projectId: string;
let ledgerId: string;
let otherLedgerId: string;
let counter = 0;

const accountSrn = (ledger: string, key: string) => {
  return `srn:project/${projectId}/ledger/${ledger}/ledger_account/${key}`;
};

const carry = (overrides: Record<string, unknown> = {}) => {
  return {
    property: 'from_account',
    action: TRANSFER,
    resource_type: 'ledger_account',
    parent: 'ledger_id',
    ...overrides,
  };
};

const register = (writer: Record<string, unknown> = {}) => {
  const registrations = parseFormationResourceTypeConfig({
    config: {
      resource_types: [
        {
          name: 'test_channel',
          handler: {
            url: `${handler.baseUrl}/formation-resources`,
            secret_env: 'HANDLER_SECRET',
          },
          writer: {
            resource_type: 'test_channel',
            create: TEST_CHANNEL_ACTIONS[0],
            update: TEST_CHANNEL_ACTIONS[1],
            delete: TEST_CHANNEL_ACTIONS[2],
            carries: [carry()],
            ...writer,
          },
          schema: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              agent_id: { type: 'string' },
              ledger_id: { type: 'string' },
              from_account: { type: 'string' },
            },
            required: ['name'],
          },
        },
      ],
    },
    builtInTypes: new Set(),
    env: { HANDLER_SECRET: 'nested-carry-secret' },
    source: 'test',
  });
  registerFormationResourceTypes({ registrations });
};

const reregister = (writer: Record<string, unknown>) => {
  unregisterFormationResourceTypes({ names: ['test_channel'] });
  register(writer);
};

/** A user who may deploy the type, and what `statements` say of the ledger. */
const deployerWith = async (statements: Statement[]): Promise<string> => {
  counter += 1;
  const admin = authenticatedTestClient(adminToken);
  const username = `nestedcarry${String(counter)}`;
  const user = await admin
    .post('/api/v1/users')
    .send({ username, password: 'nestedpass' });
  const policy = await admin.post('/api/v1/policies').send({
    document: {
      statement: [
        { effect: 'Allow', action: ['formations:*', ...TEST_CHANNEL_ACTIONS] },
        ...statements,
      ],
    },
  });
  expect(policy.status).toBe(201);
  await admin
    .put(`/api/v1/users/${user.body.id}/policies`)
    .send({ policy_ids: [policy.body.id] })
    .expect(204);
  return loginAs(username, 'nestedpass');
};

const templateOf = (properties: Record<string, unknown>) => {
  return {
    resources: {
      Pack: { type: 'test_channel', properties: { name: 'A', ...properties } },
    },
  };
};

const deploy = async (args: {
  token: string;
  properties?: Record<string, unknown>;
}) => {
  counter += 1;
  const res = await authenticatedTestClient(args.token)
    .post('/api/v1/formations')
    .send({
      project_id: projectId,
      name: `nested-carry-${String(counter)}`,
      template: templateOf(
        args.properties ?? { ledger_id: ledgerId, from_account: 'platform' }
      ),
    });
  expect(res.status).toBe(201);
  return res.body;
};

const requests = (requestType: string) => {
  return handler.recorded.filter((recorded) => {
    return recorded.body.request_type === requestType;
  });
};

const createLedger = async (): Promise<string> => {
  const client = ledgerClient({ token: adminToken, projectId });
  const { id } = await client.createLedger();
  for (const key of ['platform', 'customer']) {
    await client.account(id, key, { min_balance: null });
  }
  return id;
};

const transferAs = (token: string, from: string) => {
  return ledgerClient({ token, projectId }).transfer(ledgerId, {
    from,
    to: from === 'platform' ? 'customer' : 'platform',
    amount: '1.00',
  });
};

beforeAll(async () => {
  handler = await startFakeFormationHandler();
  const setup = await setupProjectWithUsers({
    prefix: 'nestedcarry',
    policyActions: [],
    createNoPermUser: false,
  });
  adminToken = setup.adminToken;
  projectId = setup.projectId;
  ledgerId = await createLedger();
  otherLedgerId = await createLedger();
});

afterAll(async () => {
  await handler.close();
});

beforeEach(() => {
  handler.reset();
  handler.replies.create = {
    status: 200,
    body: { physical_resource_id: 'cpk_1' },
  };
  handler.replies.update = {
    status: 200,
    body: { physical_resource_id: 'cpk_1' },
  };
  handler.replies.delete = { status: 200, body: {} };
  register();
});

afterEach(() => {
  unregisterFormationResourceTypes({ names: ['test_channel'] });
});

describe('a property naming a nested resource', () => {
  test('a deployer holding the action on that account deploys', async () => {
    const token = await deployerWith([
      {
        effect: 'Allow',
        action: [TRANSFER],
        resource: [accountSrn(ledgerId, 'platform')],
      },
    ]);

    const body = await deploy({ token });

    expect(body.error ?? null).toBeNull();
    expect(body.status).toBe('active');
    expect(requests('create')).toHaveLength(1);
  });

  test('a deployer holding it on another ledger only is refused', async () => {
    const token = await deployerWith([
      {
        effect: 'Allow',
        action: [TRANSFER],
        resource: [accountSrn(otherLedgerId, 'platform')],
      },
    ]);

    const body = await deploy({ token });

    expect(body.status).toBe('failed');
    expect(body.error.code).toBe('ACTION_NOT_HELD');
    expect(body.error.message).toContain(accountSrn(ledgerId, 'platform'));
    expect(requests('create')).toHaveLength(0);
  });

  test('a value given without its parent is refused', async () => {
    const body = await deploy({
      token: adminToken,
      properties: { from_account: 'platform' },
    });

    expect(body.status).toBe('failed');
    expect(body.error).toMatchObject({
      code: 'VALIDATION_FAILED',
      message: '`ledger_id` must name a ledger by id.',
    });
    expect(requests('create')).toHaveLength(0);
  });

  test.each([
    ['ledger_id', { ledger_id: 'led/1', from_account: 'platform' }],
    ['from_account', { from_account: 'a/b' }],
  ])('a %s no name can hold is refused', async (field, properties) => {
    const body = await deploy({
      token: adminToken,
      properties: { ledger_id: ledgerId, ...properties },
    });

    expect(body.status).toBe('failed');
    expect(body.error.code).toBe('VALIDATION_FAILED');
    expect(body.error.message).toContain(`\`${field}\` must name a`);
  });

  describe('a policy conditioned on the account key', () => {
    const conditioned: Statement[] = [
      {
        effect: 'Allow',
        action: [TRANSFER],
        condition: { StringEquals: { 'ledgers:AccountKey': 'platform' } },
      },
    ];

    test('allows the same account in a formation and in a transfer', async () => {
      const token = await deployerWith(conditioned);

      const body = await deploy({ token });
      const transfer = await transferAs(token, 'platform');

      expect(body.error ?? null).toBeNull();
      expect(body.status).toBe('active');
      expect(transfer.status).toBe(201);
    });

    test('refuses another account in a formation and in a transfer', async () => {
      const token = await deployerWith(conditioned);

      const body = await deploy({
        token,
        properties: { ledger_id: ledgerId, from_account: 'customer' },
      });
      const transfer = await transferAs(token, 'customer');

      expect(body.status).toBe('failed');
      expect(body.error.code).toBe('ACTION_NOT_HELD');
      expect(transfer.status).toBe(403);
    });

    test('reaches a built-in `ledger_account` resource as its route', async () => {
      const token = await deployerWith([
        {
          effect: 'Allow',
          action: ['ledgers:PutLedgerAccount'],
          condition: { StringEquals: { 'ledgers:AccountKey': 'reserve' } },
        },
      ]);
      const deployAccount = (key: string) => {
        counter += 1;
        return authenticatedTestClient(token)
          .post('/api/v1/formations')
          .send({
            project_id: projectId,
            name: `nested-carry-${String(counter)}`,
            template: {
              resources: {
                Account: {
                  type: 'ledger_account',
                  properties: { ledger_id: ledgerId, key },
                },
              },
            },
          });
      };

      const allowed = await deployAccount('reserve');
      const refused = await deployAccount('elsewhere');

      expect(allowed.status).toBe(201);
      expect(allowed.body.error ?? null).toBeNull();
      expect(allowed.body.status).toBe('active');
      expect(refused.status).toBe(403);
    });
  });
});

describe('a registration whose writes no name could check', () => {
  test('a carry on a nested type without `parent` is refused', () => {
    expect(() => {
      reregister({ carries: [carry({ parent: undefined })] });
    }).toThrow(
      /'test_channel' checks ledgers:CreateLedgerTransfer on one 'ledger_account'.*does not sit under project.*`parent`/
    );
  });

  test('a `parent` on a type directly under the project is refused', () => {
    expect(() => {
      reregister({
        carries: [
          carry({
            property: 'agent_id',
            action: 'agents:CreateAgentGeneration',
            resource_type: 'agent',
          }),
        ],
      });
    }).toThrow(/`parent`.*'agent'/);
  });

  test('a writer whose own type is nested is refused', () => {
    expect(() => {
      reregister({
        resource_type: 'ledger_account',
        create: 'ledgers:PutLedgerAccount',
        update: 'ledgers:PutLedgerAccount',
        delete: 'ledgers:PutLedgerAccount',
        carries: [],
      });
    }).toThrow(/checks ledgers:PutLedgerAccount on one 'ledger_account'/);
  });

  test('a type under the project and a keyed nested type register', async () => {
    reregister({
      carries: [
        {
          property: 'agent_id',
          action: 'agents:CreateAgentGeneration',
          resource_type: 'agent',
        },
        {
          property: 'name',
          by_value: {
            A: [{ action: 'tasks:GetTask', resource_type: 'task' }],
          },
        },
      ],
    });
    const token = await deployerWith([
      {
        effect: 'Allow',
        action: ['tasks:GetTask', 'agents:CreateAgentGeneration'],
        resource: [`srn:project/${projectId}`],
      },
    ]);

    const body = await deploy({ token, properties: { agent_id: 'agt_1' } });

    expect(body.error ?? null).toBeNull();
    expect(body.status).toBe('active');
  });
});

describe('an id no name can hold', () => {
  test('a handler id is checked on its collection, for an update and a delete', async () => {
    handler.replies.create = {
      status: 200,
      body: { physical_resource_id: 'ledger/pack' },
    };
    handler.replies.update = {
      status: 200,
      body: { physical_resource_id: 'ledger/pack' },
    };
    const admin = authenticatedTestClient(adminToken);
    const created = await deploy({ token: adminToken, properties: {} });

    const updated = await admin
      .put(`/api/v1/formations/${created.id}`)
      .send({ template: templateOf({ name: 'B' }) });
    const deleted = await admin.delete(`/api/v1/formations/${created.id}`);

    expect(updated.body.error ?? null).toBeNull();
    expect(updated.body.status).toBe('active');
    expect(requests('update')).toHaveLength(1);
    expect(deleted.status).toBe(200);
    expect(requests('delete')).toHaveLength(1);
  });

  test('an orchestration node naming one is a validation error', async () => {
    const res = await authenticatedTestClient(adminToken)
      .post('/api/v1/orchestrations')
      .send({
        project_id: projectId,
        name: 'bad node',
        nodes: [{ id: 'run', type: 'agent', agent_id: 'not/an id' }],
        edges: [],
      });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
  });

  test('a trigger target naming one is a validation error', async () => {
    const res = await authenticatedTestClient(adminToken)
      .post('/api/v1/triggers')
      .send({
        project_id: projectId,
        name: 'bad target',
        type: 'schedule',
        cron: '0 0 * * *',
        target_type: 'agent',
        target_id: 'not/an id',
        policy_ids: [await createAllowAllPolicy({ adminToken })],
      });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
  });
});
