import { db } from 'src/db';
import * as deployClaim from 'src/lib/formationsDeployClaim';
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
import { pollFor } from '../../fixtures/poll';
import { authenticatedTestClient } from '../../testClient';

// The handler holds the first deploy's response, so the second request lands
// while the first one's status is `creating` or `updating`.

let handler: FakeFormationHandler;
let userToken: string;
let projectId: string;
let nameCounter = 0;

const template = (kind: string, extra: string[] = []) => {
  const resources: Record<string, unknown> = {
    Chan: { type: 'test_channel', properties: { name: 'chan', kind } },
  };
  for (const logicalId of extra) {
    resources[logicalId] = {
      type: 'test_channel',
      properties: { name: logicalId.toLowerCase(), kind },
    };
  }
  return { resources };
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

const put = (args: { formationId: string; kind: string; extra?: string[] }) => {
  return authenticatedTestClient(userToken)
    .put(`/api/v1/formations/${args.formationId}`)
    .send({ template: template(args.kind, args.extra) });
};

const del = (formationId: string) => {
  return authenticatedTestClient(userToken).delete(
    `/api/v1/formations/${formationId}`
  );
};

const requestTypes = (): unknown[] => {
  return handler.recorded.map((request) => {
    return request.body.request_type;
  });
};

type OperationWire = {
  operation_type: string;
  status: string;
  error: { code: string } | null;
  updated_at: string;
};

const operationsOf = async (formationId: string): Promise<OperationWire[]> => {
  const res = await authenticatedTestClient(userToken).get(
    `/api/v1/formations/${formationId}/events`
  );
  expect(res.status).toBe(200);
  return res.body.data as OperationWire[];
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
      'formations:DeleteFormation',
      'formations:GetFormation',
      'formations:ListFormations',
      'formations:ListFormationEvents',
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
  jest.restoreAllMocks();
  unregisterFormationResourceTypes({ names: ['test_channel'] });
});

const expectInFlight = (args: {
  res: { status: number; body: { error: { code: string; meta?: unknown } } };
  status: 'creating' | 'updating' | 'deleting';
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

  test('while a delete runs is 409, and the delete finishes unchanged', async () => {
    const name = nextName();
    expect((await apply({ name, kind: 'first' })).status).toBe(201);
    const formationId = await formationIdByName(name);
    handler.reset();
    const { first: deleted, second } = await whileInFlight({
      first: del(formationId),
      second: () => {
        return put({ formationId, kind: 'second' });
      },
    });

    expectInFlight({ res: second, status: 'deleting' });
    expect(deleted.status).toBe(200);
    expect(requestTypes()).toEqual(['delete']);
  });

  test('of two updates, the second to claim deploys from the resources the first left', async () => {
    const name = nextName();
    expect((await apply({ name, kind: 'first' })).status).toBe(201);
    const formationId = await formationIdByName(name);
    handler.reset();
    const claim = deployClaim.claimFormationDeploy;
    jest
      .spyOn(deployClaim, 'claimFormationDeploy')
      .mockImplementationOnce(async (args) => {
        const landed = await put({
          formationId,
          kind: 'first',
          extra: ['Extra'],
        });
        expect(landed.status).toBe(200);
        return claim(args);
      });

    const res = await put({ formationId, kind: 'first' });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('active');
    expect(
      (res.body.resources as Array<{ logical_id: string; status: string }>).map(
        (resource) => {
          return [resource.logical_id, resource.status];
        }
      )
    ).toEqual([
      ['Chan', 'created'],
      ['Extra', 'deleted'],
    ]);
    expect(requestTypes()).toEqual(['create', 'delete']);
  });
});

describe('DELETE /api/v1/formations/:formation_id', () => {
  test('while an update runs is 409, and the update finishes unchanged', async () => {
    const name = nextName();
    expect((await apply({ name, kind: 'first' })).status).toBe(201);
    const formationId = await formationIdByName(name);
    handler.reset();
    const { first: updated, second } = await whileInFlight({
      first: put({ formationId, kind: 'second' }),
      second: () => {
        return del(formationId);
      },
    });

    expectInFlight({ res: second, status: 'updating' });
    expect(updated.status).toBe(200);
    expect(updated.body.status).toBe('active');
    expect(updated.body.template.resources.Chan.properties.kind).toBe('second');
    expect(requestTypes()).toEqual(['update']);
    const operations = await operationsOf(formationId);
    expect(
      operations.map((operation) => {
        return operation.operation_type;
      })
    ).toEqual(['create', 'update']);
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

const backdateOperations = async (args: { formationId: string }) => {
  // Raw SQL: Sequelize stamps the current time over an explicit `updatedAt`.
  await db.sequelize.query(
    `UPDATE formation_operations SET updated_at = now() - interval '1 day'
     WHERE status = 'running' AND formation_id =
       (SELECT id FROM formations WHERE public_id = :formationId)`,
    { replacements: { formationId: args.formationId } }
  );
};

const OPERATION_OF = {
  creating: 'create',
  updating: 'update',
  deleting: 'delete',
} as const;

/** Leaves the formation as a deploy whose process died mid-run leaves it. */
const strandDeploy = async (args: {
  formationId: string;
  status: 'creating' | 'updating' | 'deleting';
}) => {
  const formation = await db.Formation.findOne({
    where: { publicId: args.formationId },
  });
  if (!formation) throw new Error(`formation ${args.formationId} not found`);
  await formation.update({ status: args.status });
  await db.FormationOperation.create({
    formationId: formation.id as number,
    operationType: OPERATION_OF[args.status],
    status: 'running',
    events: null,
    plan: null,
    error: null,
  });
  await backdateOperations({ formationId: args.formationId });
};

const appliedStranded = async (
  status: 'creating' | 'updating' | 'deleting'
) => {
  const name = nextName();
  expect((await apply({ name, kind: 'first' })).status).toBe(201);
  const formationId = await formationIdByName(name);
  await strandDeploy({ formationId, status });
  handler.reset();
  return { name, formationId };
};

describe('a deploy whose process died', () => {
  test('a stranded update accepts the next update, which ends as it says', async () => {
    const { formationId } = await appliedStranded('updating');

    const res = await put({ formationId, kind: 'second' });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('active');
    expect(res.body.template.resources.Chan.properties.kind).toBe('second');
    const operations = await operationsOf(formationId);
    expect(
      operations.map((operation) => {
        return [operation.status, operation.error?.code ?? null];
      })
    ).toEqual([
      ['completed', null],
      ['failed', 'FORMATION_DEPLOY_INTERRUPTED'],
      ['completed', null],
    ]);
  });

  test('a stranded create accepts the next apply, which ends as it says', async () => {
    const { name, formationId } = await appliedStranded('creating');

    const res = await apply({ name, kind: 'second' });

    expect(res.status).toBe(200);
    expect(res.body.id).toBe(formationId);
    expect(res.body.status).toBe('active');
    expect(res.body.template.resources.Chan.properties.kind).toBe('second');
  });

  test('a stranded delete can be run again, and deletes', async () => {
    const { formationId } = await appliedStranded('deleting');

    const res = await del(formationId);

    expect(res.status).toBe(200);
    expect(requestTypes()).toEqual(['delete']);
    // Read from the table: a deleted formation's events answer 404.
    const formation = await db.Formation.findOne({
      where: { publicId: formationId },
    });
    const operations = await db.FormationOperation.findAll({
      where: { formationId: formation?.id as number },
      order: [['id', 'ASC']],
    });
    expect(
      operations.map((operation) => {
        const error = operation.error as { code: string } | null;
        return [operation.operationType, operation.status, error?.code ?? null];
      })
    ).toEqual([
      ['create', 'completed', null],
      ['delete', 'failed', 'FORMATION_DEPLOY_INTERRUPTED'],
      ['delete', 'completed', null],
    ]);
  });

  test('the deploy that took it over holds it against the next one', async () => {
    const { formationId } = await appliedStranded('updating');

    const { first: updated, second } = await whileInFlight({
      first: put({ formationId, kind: 'second' }),
      second: () => {
        return put({ formationId, kind: 'third' });
      },
    });

    expectInFlight({ res: second, status: 'updating' });
    expect(updated.status).toBe(200);
    expect(updated.body.template.resources.Chan.properties.kind).toBe('second');
  });
});

describe('a deploy that runs past the lease period', () => {
  const ttl = process.env.FORMATION_DEPLOY_LEASE_TTL_MS;

  beforeEach(() => {
    process.env.FORMATION_DEPLOY_LEASE_TTL_MS = '1500';
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (ttl === undefined) delete process.env.FORMATION_DEPLOY_LEASE_TTL_MS;
    else process.env.FORMATION_DEPLOY_LEASE_TTL_MS = ttl;
  });

  test('a renewal that fails does not stop the deploy', async () => {
    const name = nextName();
    expect((await apply({ name, kind: 'first' })).status).toBe(201);
    const formationId = await formationIdByName(name);
    handler.reset();

    const { first: updated, second } = await whileInFlight({
      first: put({ formationId, kind: 'second' }),
      second: async () => {
        // Installed once the claim is done, so the only update it meets is a renewal.
        const renewal = jest
          .spyOn(db.FormationOperation, 'update')
          .mockRejectedValueOnce(new Error('database is down'));
        await pollFor({
          read: () => {
            return renewal.mock.calls.length;
          },
          pick: (calls) => {
            return calls > 0 ? calls : undefined;
          },
        });
        return put({ formationId, kind: 'third' });
      },
    });

    expectInFlight({ res: second, status: 'updating' });
    expect(updated.status).toBe(200);
    expect(updated.body.status).toBe('active');
    expect(updated.body.template.resources.Chan.properties.kind).toBe('second');
  });

  test('renews its operation and stays protected by the 409', async () => {
    const name = nextName();
    expect((await apply({ name, kind: 'first' })).status).toBe(201);
    const formationId = await formationIdByName(name);
    handler.reset();

    const { first: updated, second } = await whileInFlight({
      first: put({ formationId, kind: 'second' }),
      second: async () => {
        await backdateOperations({ formationId });
        const since = Date.now();
        await pollFor({
          read: () => {
            return operationsOf(formationId);
          },
          pick: (operations) => {
            return operations.find((operation) => {
              return (
                operation.status === 'running' &&
                new Date(operation.updated_at).getTime() >= since - 60_000
              );
            });
          },
        });
        return put({ formationId, kind: 'third' });
      },
    });

    expectInFlight({ res: second, status: 'updating' });
    expect(updated.status).toBe(200);
    expect(updated.body.template.resources.Chan.properties.kind).toBe('second');
  });
});
