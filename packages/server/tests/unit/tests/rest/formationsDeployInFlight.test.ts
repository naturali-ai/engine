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

// The handler holds the first deploy's response, so the second request lands
// while the first one's status is `creating` or `updating`.

let handler: FakeFormationHandler;
let userToken: string;
let projectId: string;
let nameCounter = 0;

const template = (kind: string) => {
  return {
    resources: {
      Chan: { type: 'test_channel', properties: { name: 'chan', kind } },
    },
  };
};

const nextName = () => {
  nameCounter += 1;
  return `in-flight-${String(nameCounter)}`;
};

const apply = (args: { name: string; kind: string }) => {
  return authenticatedTestClient(userToken)
    .post('/api/v1/formations/apply')
    .send({
      project_id: projectId,
      name: args.name,
      template: template(args.kind),
    });
};

const put = (args: { formationId: string; kind: string }) => {
  return authenticatedTestClient(userToken)
    .put(`/api/v1/formations/${args.formationId}`)
    .send({ template: template(args.kind) });
};

const formationIdByName = async (name: string): Promise<string> => {
  const res = await authenticatedTestClient(userToken).get(
    `/api/v1/formations?project_id=${projectId}`
  );
  expect(res.status).toBe(200);
  const found = (res.body.data as Array<{ id: string; name: string }>).find(
    (formation) => {
      return formation.name === name;
    }
  );
  if (!found) throw new Error(`formation ${name} not listed`);
  return found.id;
};

/**
 * Sends `second` while the handler holds `first`'s deploy call, then releases
 * it; both responses settle before the test asserts, failing or not.
 */
const whileInFlight = async <T>(args: {
  first: PromiseLike<T>;
  second: () => PromiseLike<T>;
}): Promise<{ first: T; second: T }> => {
  const { arrived, release } = handler.hold();
  const first = Promise.resolve(args.first);
  try {
    await arrived;
    const second = await args.second();
    release();
    return { first: await first, second };
  } finally {
    release();
    await first.catch(() => {
      return undefined;
    });
  }
};

beforeAll(async () => {
  handler = await startFakeFormationHandler();
  const setup = await setupProjectWithUsers({
    prefix: 'fminflight',
    policyActions: [
      'formations:ApplyFormation',
      'formations:CreateFormation',
      'formations:UpdateFormation',
      'formations:GetFormation',
      'formations:ListFormations',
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

beforeEach(() => {
  handler.reset();
  registerFormationResourceTypes({ registrations: [handler.registration({})] });
});

afterEach(() => {
  unregisterFormationResourceTypes({ names: ['test_channel'] });
});

const expectInFlight = (args: {
  res: { status: number; body: { error: { code: string; meta?: unknown } } };
  status: 'creating' | 'updating';
}) => {
  expect(args.res.status).toBe(409);
  expect(args.res.body.error.code).toBe('FORMATION_DEPLOY_IN_PROGRESS');
  expect(args.res.body.error.meta).toEqual({ status: args.status });
};

describe('PUT /api/v1/formations/:formation_id', () => {
  test('while the create runs is 409, and the create finishes unchanged', async () => {
    const name = nextName();
    const { first: created, second } = await whileInFlight({
      first: apply({ name, kind: 'first' }),
      second: async () => {
        const formationId = await formationIdByName(name);
        return put({ formationId, kind: 'second' });
      },
    });

    expectInFlight({ res: second, status: 'creating' });
    expect(created.status).toBe(201);
    expect(created.body.status).toBe('active');
    expect(created.body.template.resources.Chan.properties.kind).toBe('first');
    expect(handler.recorded).toHaveLength(1);
  });

  test('while another update runs is 409, and that update finishes unchanged', async () => {
    const name = nextName();
    expect((await apply({ name, kind: 'first' })).status).toBe(201);
    const formationId = await formationIdByName(name);
    handler.reset();
    const { first: updated, second } = await whileInFlight({
      first: put({ formationId, kind: 'second' }),
      second: () => {
        return put({ formationId, kind: 'third' });
      },
    });

    expectInFlight({ res: second, status: 'updating' });
    expect(updated.status).toBe(200);
    expect(updated.body.status).toBe('active');
    expect(updated.body.template.resources.Chan.properties.kind).toBe('second');
    expect(handler.recorded).toHaveLength(1);
  });
});

describe('POST /api/v1/formations/apply', () => {
  test('while the create runs is 409, and the create finishes unchanged', async () => {
    const name = nextName();
    const { first: created, second } = await whileInFlight({
      first: apply({ name, kind: 'first' }),
      second: () => {
        return apply({ name, kind: 'second' });
      },
    });

    expectInFlight({ res: second, status: 'creating' });
    expect(created.status).toBe(201);
    expect(created.body.status).toBe('active');
    expect(created.body.template.resources.Chan.properties.kind).toBe('first');
    expect(handler.recorded).toHaveLength(1);
  });

  test('while an update runs is 409, and the update finishes unchanged', async () => {
    const name = nextName();
    expect((await apply({ name, kind: 'first' })).status).toBe(201);
    handler.reset();
    const { first: updated, second } = await whileInFlight({
      first: apply({ name, kind: 'second' }),
      second: () => {
        return apply({ name, kind: 'third' });
      },
    });

    expectInFlight({ res: second, status: 'updating' });
    expect(updated.status).toBe(200);
    expect(updated.body.status).toBe('active');
    expect(updated.body.template.resources.Chan.properties.kind).toBe('second');
    expect(handler.recorded).toHaveLength(1);
  });

  test('once the deploy settles, the next apply runs', async () => {
    const name = nextName();
    expect((await apply({ name, kind: 'first' })).status).toBe(201);

    const next = await apply({ name, kind: 'second' });

    expect(next.status).toBe(200);
    expect(next.body.status).toBe('active');
  });
});
