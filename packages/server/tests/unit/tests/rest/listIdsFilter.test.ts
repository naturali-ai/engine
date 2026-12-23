import {
  createScopedPrincipal,
  setupProjectWithUsers,
} from '../../fixtures/bootstrap';
import { authenticatedTestClient, testClient } from '../../testClient';

const MODULES = [
  {
    path: 'tools',
    actions: ['tools:CreateTool', 'tools:ListTools'],
    listAction: 'tools:ListTools',
    body: { type: 'client' },
  },
  {
    path: 'orchestrations',
    actions: [
      'orchestrations:CreateOrchestration',
      'orchestrations:ListOrchestrations',
    ],
    listAction: 'orchestrations:ListOrchestrations',
    body: {
      nodes: [{ id: 'wait', type: 'delay', duration: 'PT1S' }],
      edges: [],
    },
  },
];

/** `ids` repeats: `?ids=a&ids=b`. */
describe.each(MODULES)('GET /$path?ids=', (module) => {
  let userToken: string;
  let noPermToken: string;
  let readerToken: string;
  let projectId: string;
  const ids: Record<string, string> = {};

  const list = (args: {
    ids: string[];
    rest?: Record<string, string>;
    token?: string;
  }) => {
    const params = new URLSearchParams({ project_id: projectId, ...args.rest });
    for (const id of args.ids) params.append('ids', id);
    return authenticatedTestClient(args.token ?? userToken).get(
      `/api/v1/${module.path}?${params}`
    );
  };

  const idsIn = (body: { data: { id: string }[] }) => {
    return body.data
      .map((item) => {
        return item.id;
      })
      .sort();
  };

  const create = async (args: {
    name: string;
    token: string;
    project: string;
  }) => {
    const response = await authenticatedTestClient(args.token)
      .post(`/api/v1/${module.path}`)
      .send({ project_id: args.project, name: args.name, ...module.body });
    expect(response.status).toBe(201);
    ids[args.name] = response.body.id;
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: `${module.path}idsfilter`,
      policyActions: module.actions,
      createOtherProject: true,
      createNoPermUser: true,
    });
    userToken = setup.userToken;
    noPermToken = setup.noPermToken!;
    projectId = setup.projectId;
    readerToken = await createScopedPrincipal({
      adminToken: setup.adminToken,
      projectId,
      username: `${module.path}idsreader`,
      actions: [module.listAction],
    });
    for (const name of ['first', 'second', 'third']) {
      await create({ name, token: userToken, project: projectId });
    }
    await create({
      name: 'elsewhere',
      token: setup.adminToken,
      project: setup.otherProjectId!,
    });
  });

  test('answers only the ones named, an unknown id absent', async () => {
    const response = await list({
      ids: [ids.first, ids.second, 'unknown_1'],
    });
    expect(response.status).toBe(200);
    expect(idsIn(response.body)).toEqual([ids.first, ids.second].sort());
  });

  test('answers a named one as its own read does', async () => {
    const [listed] = (await list({ ids: [ids.first] })).body.data;
    expect(listed).toMatchObject({ id: ids.first, name: 'first' });
  });

  test('answers only the ones the caller may read', async () => {
    const response = await authenticatedTestClient(readerToken).get(
      `/api/v1/${module.path}?ids=${ids.first}&ids=${ids.elsewhere}`
    );
    expect(response.status).toBe(200);
    expect(idsIn(response.body)).toEqual([ids.first]);
  });

  test('pages within the set, and refuses the cursor with another', async () => {
    const named = [ids.first, ids.second, ids.third];
    const first = await list({ ids: named, rest: { limit: '2' } });
    expect(first.body.data).toHaveLength(2);
    const rest = { limit: '2', cursor: first.body.next_cursor };
    const next = await list({ ids: named, rest });
    expect(next.status).toBe(200);
    expect([...idsIn(first.body), ...idsIn(next.body)].sort()).toEqual(
      [...named].sort()
    );
    const other = await list({ ids: [ids.first], rest });
    expect(other.status).toBe(400);
    expect(other.body.error.code).toBe('INVALID_CURSOR');
  });

  test.each([
    [
      'more than 100 ids',
      Array.from({ length: 101 }, (_, index) => {
        return `unknown_${index}`;
      }),
    ],
    ['an empty id', ['']],
  ])('%s is VALIDATION_FAILED', async (_, named) => {
    const response = await list({ ids: named });
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('VALIDATION_FAILED');
    expect(response.body.error.meta.parameter).toBe('ids');
  });

  test('100 ids are accepted', async () => {
    const response = await list({
      ids: [
        ids.second,
        ...Array.from({ length: 99 }, (_, index) => {
          return `unknown_${index}`;
        }),
      ],
    });
    expect(response.status).toBe(200);
    expect(idsIn(response.body)).toEqual([ids.second]);
  });

  test('requires authentication and the list action', async () => {
    const anonymous = await testClient.get(
      `/api/v1/${module.path}?ids=${ids.first}`
    );
    expect(anonymous.status).toBe(401);
    const denied = await list({ ids: [ids.first], token: noPermToken });
    expect(denied.status).toBe(403);
  });
});
