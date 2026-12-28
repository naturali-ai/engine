import { asWire, captureEvents } from '../../fixtures/eventCapture';
import { setupSupervisedProject } from '../../fixtures/supervisionContent';
import { authenticatedTestClient } from '../../testClient';

const ACTIVE = { status: 409, code: 'LEGAL_HOLD_ACTIVE' };

type World = Awaited<ReturnType<typeof setupSupervisedProject>>;

let world: World;
let projectId: string;

const hold = (more: object = {}, token?: string) => {
  const body = { project_id: projectId, reason: 'a lawsuit', ...more };
  return world.call('post', '/legal-holds', body, token);
};

const release = (id: string, token?: string) => {
  return world.call('post', `/legal-holds/${id}/release`, {}, token);
};

const remove = (query: object = {}) => {
  return world.refusal(world.call('delete', `/projects/${projectId}`, query));
};

beforeAll(async () => {
  world = await setupSupervisedProject('legalholds');
  ({ projectId } = world);
}, 60_000);

test('one is made, listed, and released once', async () => {
  const made = await world.done(hold());
  expect(made).toMatchObject({
    project_id: projectId,
    reason: 'a lawsuit',
    created_by: { type: 'user', kind: 'human' },
    released_by: null,
    released_at: null,
  });
  const { data } = await world.done(
    world.call('get', '/legal-holds', { project_id: projectId })
  );
  expect(data).toEqual([made]);

  const released = await world.done(release(made.id));
  expect(released).toMatchObject({ released_by: made.created_by });
  expect(await world.done(release(made.id))).toEqual(released);
  expect(
    await world.done(world.call('get', `/legal-holds/${made.id}`))
  ).toEqual(released);
});

test('whoever may makes one, and only a person releases it', async () => {
  const { body: key } = await authenticatedTestClient(world.adminToken)
    .post('/api/v1/api-keys')
    .send({ name: 'holds', project_id: projectId });
  const { id } = await world.done(hold({}, key.key));
  expect(await world.refusal(release(id, key.key))).toEqual({
    status: 403,
    code: 'SUPERVISION_ROLE_FORBIDDEN',
  });
  await world.done(release(id));
});

test.each(['a\u0000b', 'half \ud83d'])(
  '400 for a reason nothing keeps: %j',
  async (reason) => {
    expect(await world.refusal(hold({ reason }))).toEqual({
      status: 400,
      code: 'VALIDATION_FAILED',
    });
  }
);

test('its events say that it is, and neither why nor by whom', async () => {
  const announced = async (type: string, action: () => Promise<unknown>) => {
    const events = await captureEvents({
      type,
      action,
      where: ({ projectPublicId }) => {
        return projectPublicId === projectId;
      },
      settle: true,
    });
    return events.map(({ data }) => {
      return asWire(data);
    });
  };
  let made = { id: '', created_at: '' };
  const created = await announced('legal_holds.created', async () => {
    made = await world.done(hold());
  });
  const { id, created_at } = made;
  const notice = { id, project_id: projectId, created_at };
  expect(created).toEqual([{ ...notice, released_at: null }]);
  let released_at: string | undefined;
  const released = await announced('legal_holds.released', async () => {
    ({ released_at } = await world.done(release(id)));
    await world.done(release(id));
  });
  expect(released).toEqual([{ ...notice, released_at }]);
});

test('while one is active nothing is erased, and the project stays', async () => {
  const subject = 'held';
  const id = await world.closed(subject);
  await world.observe(subject);
  const erase = () => {
    return world.call('delete', `/supervisions/${id}/content`);
  };
  const purge = (route = '') => {
    const body = { project_id: projectId, subject };
    return world.call('post', `/supervision-purges${route}`, body);
  };
  const holds = [await world.done(hold()), await world.done(hold())];

  for (const { id: held } of holds) {
    expect(await world.refusal(erase())).toEqual(ACTIVE);
    expect(await world.refusal(purge())).toEqual(ACTIVE);
    expect(await world.done(purge('/preview'))).toMatchObject({
      legal_hold: true,
    });
    expect(await remove()).toEqual(ACTIVE);
    expect(await remove({ force: true })).toEqual(ACTIVE);
    await world.done(release(held));
  }

  expect(await world.done(purge('/preview'))).toMatchObject({
    legal_hold: false,
  });
  await world.done(erase());
  expect(await world.done(purge())).toMatchObject({ observations: 1 });
  expect(await remove()).toEqual({
    status: 409,
    code: 'PROJECT_HAS_DEPENDENTS',
  });
});

/** Last: it deletes the project. */
test('a released one goes with its project', async () => {
  expect(await remove({ force: true })).toEqual({
    status: 204,
    code: undefined,
  });
});
