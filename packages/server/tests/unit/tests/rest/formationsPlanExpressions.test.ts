import {
  registerFormationResourceTypes,
  unregisterFormationResourceTypes,
} from 'src/lib/formationsRegistry';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import {
  type FakeFormationHandler,
  startFakeFormationHandler,
  TEST_CHANNEL_ACTIONS,
} from '../../fixtures/formationHandler';
import { authenticatedTestClient } from '../../testClient';

// A plan of the template a formation was deployed with answers `no_change`
// whichever expression a property holds; one naming a resource the plan cannot
// resolve yet shows as declared.

type Change = {
  logical_id: string;
  action: string;
  diff: { desired: Record<string, unknown> };
};

let handler: FakeFormationHandler;
let userToken: string;
let projectId: string;

const deploy = async (args: { name: string; template: unknown }) => {
  const res = await authenticatedTestClient(userToken)
    .post('/api/v1/formations')
    .send({ project_id: projectId, ...args });
  expect(res.status).toBe(201);
  expect(res.body.status).toBe('active');
  return res.body as {
    id: string;
    resources: Array<{ logical_id: string; physical_resource_id: string }>;
  };
};

const plan = async (body: Record<string, unknown>) => {
  const res = await authenticatedTestClient(userToken)
    .post('/api/v1/formations/plan')
    .send({ project_id: projectId, ...body });
  expect(res.status).toBe(200);
  return {
    hasChanges: res.body.has_changes as boolean,
    byId: Object.fromEntries(
      (res.body.changes as Change[]).map((change) => {
        return [change.logical_id, change];
      })
    ),
  };
};

const policy = (resource: unknown[]) => {
  return {
    type: 'policy',
    properties: {
      document: {
        statement: [{ effect: 'Allow', action: ['tools:CallTool'], resource }],
      },
    },
  };
};

const readerPolicy = {
  type: 'policy',
  properties: {
    document: {
      statement: [{ effect: 'Allow', action: ['tools:ListTools'] }],
    },
  },
};

const deskReadingChan = {
  resources: {
    Desk: {
      type: 'test_channel',
      properties: {
        name: 'Desk',
        kind: 'whatsapp',
        agent_id: { ref_attr: 'Chan.agent_id' },
      },
    },
    Chan: {
      type: 'test_channel',
      properties: { name: 'Support', kind: 'whatsapp' },
    },
  },
};

beforeAll(async () => {
  handler = await startFakeFormationHandler();
  const setup = await setupProjectWithUsers({
    prefix: 'fmplanexpr',
    policyActions: [
      'formations:PlanFormation',
      'formations:CreateFormation',
      'policies:CreatePolicy',
      'policies:GetPolicy',
      'agents:CreateAgentGeneration',
      ...TEST_CHANNEL_ACTIONS,
    ],
    createNoPermUser: false,
  });
  userToken = setup.userToken;
  projectId = setup.projectId;
});

afterAll(async () => {
  await handler.close();
});

describe('a plan of a policy reading an srn', () => {
  const template = {
    resources: {
      ToolPolicy: policy([{ srn: 'Leitor' }]),
      Leitor: readerPolicy,
    },
  };

  test('answers no_change for the template it was deployed with', async () => {
    const formation = await deploy({ name: 'plan-expr-srn', template });

    const { hasChanges, byId } = await plan({
      formation_id: formation.id,
      template,
    });

    expect(byId.ToolPolicy.action).toBe('no_change');
    expect(byId.Leitor.action).toBe('no_change');
    expect(hasChanges).toBe(false);
  });

  test('resolves the srn of a resource that exists and shows the one of a resource to create as declared', async () => {
    const formation = await deploy({
      name: 'plan-expr-srn-new',
      template: { resources: { Leitor: readerPolicy } },
    });
    const leitorId = formation.resources.find((resource) => {
      return resource.logical_id === 'Leitor';
    })?.physical_resource_id;

    const { byId } = await plan({
      formation_id: formation.id,
      template: {
        resources: {
          ToolPolicy: policy([{ srn: 'Leitor' }, { srn: 'Novo' }]),
          Leitor: readerPolicy,
          Novo: readerPolicy,
        },
      },
    });

    expect(byId.ToolPolicy.action).toBe('create');
    const { statement } = byId.ToolPolicy.diff.desired.document as {
      statement: Array<{ resource: unknown[] }>;
    };
    expect(statement[0].resource).toEqual([
      expect.stringContaining(String(leitorId)),
      { srn: 'Novo' },
    ]);
  });
});

describe('a plan of a resource reading a ref_attr', () => {
  beforeEach(() => {
    handler.reset();
    registerFormationResourceTypes({
      registrations: [handler.registration({ capabilities: ['read'] })],
    });
    let created = 0;
    handler.replies.create = () => {
      created += 1;
      return {
        status: 200,
        body: { physical_resource_id: `chn_${String(created)}` },
      };
    };
    handler.replies.read = (body) => {
      const id = String(body.physical_resource_id);
      return {
        status: 200,
        body: {
          exists: true,
          physical_resource_id: id,
          properties:
            id === 'chn_1'
              ? { name: 'Support', kind: 'whatsapp' }
              : { name: 'Desk', kind: 'whatsapp', agent_id: 'agent_published' },
          outputs: { agent_id: 'agent_published' },
        },
      };
    };
  });

  afterEach(() => {
    unregisterFormationResourceTypes({ names: ['test_channel'] });
  });

  test('answers no_change for the template it was deployed with', async () => {
    const formation = await deploy({
      name: 'plan-expr-ref-attr',
      template: deskReadingChan,
    });

    const { hasChanges, byId } = await plan({
      formation_id: formation.id,
      template: deskReadingChan,
    });

    expect(byId.Desk.action).toBe('no_change');
    expect(byId.Chan.action).toBe('no_change');
    expect(hasChanges).toBe(false);
  });

  test('shows a ref_attr whose attributes do not read as declared', async () => {
    const formation = await deploy({
      name: 'plan-expr-ref-attr-unread',
      template: deskReadingChan,
    });
    handler.replies.read = { status: 500, body: {} };

    const { byId } = await plan({
      formation_id: formation.id,
      template: deskReadingChan,
    });

    expect(byId.Desk.diff.desired.agent_id).toEqual({
      ref_attr: 'Chan.agent_id',
    });
  });

  test('shows a ref_attr to a resource to create as declared', async () => {
    const { byId } = await plan({ template: deskReadingChan });

    expect(byId.Desk.action).toBe('create');
    expect(byId.Desk.diff.desired).toEqual({
      name: 'Desk',
      kind: 'whatsapp',
      agent_id: { ref_attr: 'Chan.agent_id' },
    });
  });
});
