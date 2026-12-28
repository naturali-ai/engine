import { db } from 'src/db';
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

let handler: FakeFormationHandler;
let adminToken: string;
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

const client = () => {
  return authenticatedTestClient(userToken);
};

const apply = (args: { name: string } & Record<string, unknown>) => {
  return client()
    .post('/api/v1/formations/apply')
    .send({ project_id: projectId, template: template('first'), ...args });
};

const put = (id: string, body: Record<string, unknown>) => {
  return client().put(`/api/v1/formations/${id}`).send(body);
};

const read = async (id: string) => {
  const res = await client().get(`/api/v1/formations/${id}`);
  expect(res.status).toBe(200);
  return res.body;
};

const listedVersion = async (id: string) => {
  const res = await client().get(`/api/v1/formations?project_id=${projectId}`);
  expect(res.status).toBe(200);
  return (res.body.data as { id: string; version: number }[]).find((item) => {
    return item.id === id;
  })?.version;
};

const createFormation = async () => {
  nameCounter += 1;
  const res = await apply({
    name: `precondition-${String(nameCounter)}`,
    metadata: { by: 'creator' },
  });
  expect(res.status).toBe(201);
  expect(res.body.status).toBe('active');
  handler.reset();
  return res.body as { id: string; name: string; version: number };
};

const expectConflict = (args: {
  res: { status: number; body: { error: { code: string; meta?: unknown } } };
  current: number;
  expected: number;
}) => {
  expect(args.res.status).toBe(409);
  expect(args.res.body.error.code).toBe('VERSION_CONFLICT');
  expect(args.res.body.error.meta).toEqual({
    current_version: args.current,
    expected_version: args.expected,
  });
};

beforeAll(async () => {
  handler = await startFakeFormationHandler();
  const setup = await setupProjectWithUsers({
    prefix: 'fmprecond',
    policyActions: ['formations:*', ...TEST_CHANNEL_ACTIONS],
    createNoPermUser: false,
  });
  adminToken = setup.adminToken;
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

describe('PUT /api/v1/formations/:formation_id naming a version', () => {
  test('an earlier version is refused and nothing is written', async () => {
    const { id, version } = await createFormation();
    const edited = await put(id, {
      template: template('person'),
      metadata: { by: 'person' },
    });
    expect(edited.status).toBe(200);
    const before = await read(id);
    handler.reset();

    const res = await put(id, {
      template: template('stale'),
      metadata: { by: 'stale' },
      expected_version: version,
    });

    expectConflict({ res, current: before.version, expected: version });
    expect(await read(id)).toEqual(before);
    expect(handler.recorded).toEqual([]);
    const events = await client().get(`/api/v1/formations/${id}/events`);
    expect(events.body.data).toHaveLength(2);
  });

  test('If-Match names the same version', async () => {
    const { id, version } = await createFormation();
    const current = await put(id, { template: template('second') }).set(
      'If-Match',
      `"${String(version)}"`
    );
    expect(current.status).toBe(200);

    const stale = await put(id, { template: template('third') }).set(
      'If-Match',
      `"${String(version)}"`
    );

    expectConflict({
      res: stale,
      current: current.body.version,
      expected: version,
    });
  });

  test('of two updates sent together, one applies and the other is refused', async () => {
    const { id, version } = await createFormation();

    const responses = await Promise.all(
      ['left', 'right'].map((kind) => {
        return put(id, {
          template: template(kind),
          metadata: { by: kind },
          expected_version: version,
        });
      })
    );

    const applied = responses.filter((res) => {
      return res.status === 200;
    });
    const refused = responses.filter((res) => {
      return res.status === 409;
    });
    expect(applied).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect(refused[0].body.error.code).toBe('VERSION_CONFLICT');
    const after = await read(id);
    expect(after.template).toEqual(applied[0].body.template);
    expect(after.metadata).toEqual(applied[0].body.metadata);
  });

  test('the version an update answers names the next one', async () => {
    const { id, version } = await createFormation();

    const first = await put(id, {
      template: template('second'),
      expected_version: version,
    });
    expect(first.status).toBe(200);
    expect(first.body.version).toBeGreaterThan(version);
    const second = await put(id, {
      template: template('second'),
      metadata: { step: 2 },
      expected_version: first.body.version,
    });

    expect(second.status).toBe(200);
    expect(second.body.metadata).toEqual({ step: 2 });
    expect(second.body.version).toBe((await read(id)).version);
    expect(second.body.version).toBe(await listedVersion(id));
  });

  test('an update answers its own last version, not a later write’s', async () => {
    const { id, version } = await createFormation();
    // The write of another caller, between the deploy settling and its answer.
    db.Formation.addHook('afterUpdate', 'overtake', async (row) => {
      if (row.get('status') !== 'active') return;
      db.Formation.removeHook('afterUpdate', 'overtake');
      await db.sequelize.query(
        `UPDATE formations SET metadata_jsonb = '{"by":"person"}' WHERE public_id = :id`,
        { replacements: { id } }
      );
    });

    const first = await put(id, {
      template: template('second'),
      expected_version: version,
    });

    expect(first.status).toBe(200);
    const next = await put(id, {
      template: template('second'),
      metadata: { by: 'stale' },
      expected_version: first.body.version,
    });
    expect(next.status).toBe(409);
    expect(next.body.error.code).toBe('VERSION_CONFLICT');
    expect((await read(id)).metadata).toEqual({ by: 'person' });
  });

  test('a version read while a deploy runs is refused once it settles', async () => {
    const { id } = await createFormation();
    const { arrived, release } = handler.hold();
    const running = Promise.resolve(put(id, { template: template('second') }));
    let midway: number;
    try {
      await arrived;
      midway = (await read(id)).version;
      const during = await put(id, {
        template: template('third'),
        expected_version: midway,
      });
      expect(during.status).toBe(409);
      expect(during.body.error.code).toBe('FORMATION_DEPLOY_IN_PROGRESS');
    } finally {
      release();
      await running;
    }

    const res = await put(id, {
      template: template('third'),
      expected_version: midway,
    });

    expectConflict({
      res,
      current: (await read(id)).version,
      expected: midway,
    });
  });

  test('a version that is not an integer is 400', async () => {
    const { id } = await createFormation();

    const res = await put(id, {
      template: template('second'),
      expected_version: '1',
    });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
  });

  test('without one, an update applies over a later version', async () => {
    const { id } = await createFormation();
    await put(id, { template: template('second') });

    const res = await put(id, { template: template('third') });

    expect(res.status).toBe(200);
    expect(res.body.template.resources.Chan.properties.kind).toBe('third');
  });
});

describe('what moves the version', () => {
  const prefix = process.env.NATURALI_ENGINE_SYSTEM_TAG_PREFIX;

  beforeAll(() => {
    process.env.NATURALI_ENGINE_SYSTEM_TAG_PREFIX = 'platform_';
  });

  afterAll(() => {
    if (prefix === undefined) {
      delete process.env.NATURALI_ENGINE_SYSTEM_TAG_PREFIX;
    } else process.env.NATURALI_ENGINE_SYSTEM_TAG_PREFIX = prefix;
  });

  test('a failed update, which keeps the metadata it sent', async () => {
    const { id, version } = await createFormation();
    handler.replies = { update: { status: 500, body: {} } };

    const failed = await put(id, {
      template: template('second'),
      metadata: { by: 'failed' },
    });

    expect(failed.status).toBe(200);
    expect(failed.body.status).toBe('failed');
    const after = await read(id);
    expect(after.metadata).toEqual({ by: 'failed' });
    expect(after.version).toBe(failed.body.version);
    expect(after.version).toBeGreaterThan(version);
    handler.reset();
    expectConflict({
      res: await put(id, {
        template: template('third'),
        expected_version: version,
      }),
      current: after.version,
      expected: version,
    });
  });

  test('a delete that was refused after it began', async () => {
    const { id, version } = await createFormation();
    handler.replies = { delete: { status: 500, body: {} } };

    const refused = await client().delete(`/api/v1/formations/${id}`);

    expect(refused.status).toBe(409);
    const after = await read(id);
    expect(after.status).toBe('delete_failed');
    expect(after.version).toBeGreaterThan(version);
    expect(await listedVersion(id)).toBe(after.version);
  });

  test('a system tag', async () => {
    const { id, version } = await createFormation();

    const tagged = await authenticatedTestClient(adminToken)
      .put(`/api/v1/formations/${id}/system-tags`)
      .send({ platform_managed: 'true' });

    expect(tagged.status).toBe(200);
    expect((await read(id)).version).toBe(version + 1);
  });

  test('a write of the row or of a resource that names no version', async () => {
    const { id, version } = await createFormation();

    await db.sequelize.query(
      `UPDATE formations SET metadata_jsonb = '{}' WHERE public_id = :id`,
      { replacements: { id } }
    );
    expect((await read(id)).version).toBe(version + 1);

    await db.sequelize.query(
      `UPDATE formation_resources SET status = 'failed' WHERE formation_id =
         (SELECT id FROM formations WHERE public_id = :id)`,
      { replacements: { id } }
    );
    expect((await read(id)).version).toBe(version + 2);
  });
});

describe('POST /api/v1/formations/apply naming a version', () => {
  test('is refused at another version, and applies at the current one', async () => {
    const { id, name, version } = await createFormation();
    const edited = await put(id, { template: template('person') });

    expectConflict({
      res: await apply({ name, expected_version: version }),
      current: edited.body.version,
      expected: version,
    });

    const applied = await apply({
      name,
      template: template('second'),
      expected_version: edited.body.version,
    });
    expect(applied.status).toBe(200);
    expect(applied.body.version).toBeGreaterThan(edited.body.version);
  });

  test('is 404 for a name no formation holds, and creates none', async () => {
    const res = await apply({ name: 'precondition-free', expected_version: 1 });

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('RESOURCE_NOT_FOUND');
    const list = await client().get(
      `/api/v1/formations?project_id=${projectId}`
    );
    expect(
      (list.body.data as { name: string }[]).map((item) => {
        return item.name;
      })
    ).not.toContain('precondition-free');
  });
});
