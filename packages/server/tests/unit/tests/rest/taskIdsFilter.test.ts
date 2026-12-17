import {
  createScopedPrincipal,
  setupProjectWithUsers,
} from '../../fixtures/bootstrap';
import { authenticatedTestClient, testClient } from '../../testClient';

/** `ids` repeats, as `status` does: `?ids=a&ids=b`. */
const queryOf = (args: { ids: string[]; rest?: Record<string, string> }) => {
  const params = new URLSearchParams(args.rest);
  for (const id of args.ids) params.append('ids', id);
  return params.toString();
};

describe('GET /tasks?ids=', () => {
  let adminToken: string;
  let userToken: string;
  let noPermToken: string;
  let readerToken: string;
  let projectId: string;
  let otherProjectId: string;
  const ids: Record<string, string> = {};

  const list = (args: {
    ids: string[];
    rest?: Record<string, string>;
    token?: string;
  }) => {
    return authenticatedTestClient(args.token ?? userToken).get(
      `/api/v1/tasks?${queryOf(args)}`
    );
  };

  const listIds = async (args: {
    ids: string[];
    rest?: Record<string, string>;
    token?: string;
  }) => {
    const response = await list(args);
    expect(response.status).toBe(200);
    return response.body.data
      .map((task: { id: string }) => {
        return task.id;
      })
      .sort();
  };

  const idsOf = (...names: string[]) => {
    return names
      .map((name) => {
        return ids[name];
      })
      .sort();
  };

  const createWorkflow = async (args: { token: string; project: string }) => {
    const response = await authenticatedTestClient(args.token)
      .post('/api/v1/workflows')
      .send({
        project_id: args.project,
        name: 'task-ids-filter',
        states: [
          { name: 'open', initial: true },
          { name: 'done', terminal: true },
        ],
        transitions: [{ name: 'finish', from: ['open'], to: 'done' }],
      });
    expect(response.status).toBe(201);
    return response.body.id as string;
  };

  const createTask = async (args: {
    name: string;
    token: string;
    project: string;
    workflow: string;
  }) => {
    const response = await authenticatedTestClient(args.token)
      .post('/api/v1/tasks')
      .send({
        project_id: args.project,
        workflow_id: args.workflow,
        title: args.name,
      });
    expect(response.status).toBe(201);
    ids[args.name] = response.body.id;
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'taskidsfilter',
      policyActions: [
        'workflows:CreateWorkflow',
        'tasks:CreateTask',
        'tasks:ListTasks',
        'tasks:TransitionTask',
        'tasks:UpdateTaskDependencies',
      ],
      createOtherProject: true,
      createNoPermUser: true,
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;
    noPermToken = setup.noPermToken!;
    projectId = setup.projectId;
    otherProjectId = setup.otherProjectId!;
    readerToken = await createScopedPrincipal({
      adminToken,
      projectId,
      username: 'taskidsfilterreader',
      actions: ['tasks:ListTasks'],
    });

    const workflow = await createWorkflow({
      token: userToken,
      project: projectId,
    });
    for (const name of ['first', 'second', 'third', 'blocker', 'finished']) {
      await createTask({
        name,
        token: userToken,
        project: projectId,
        workflow,
      });
    }
    await createTask({
      name: 'elsewhere',
      token: adminToken,
      project: otherProjectId,
      workflow: await createWorkflow({
        token: adminToken,
        project: otherProjectId,
      }),
    });

    const dependency = await authenticatedTestClient(userToken)
      .post(`/api/v1/tasks/${ids.first}/dependencies`)
      .send({ depends_on_task_id: ids.blocker });
    expect(dependency.status).toBe(201);
    const finished = await authenticatedTestClient(userToken)
      .post(`/api/v1/tasks/${ids.finished}/transitions`)
      .send({ transition: 'finish' });
    expect(finished.status).toBe(200);
  });

  test('answers only the tasks named', async () => {
    expect(
      await listIds({
        ids: [ids.first, ids.second],
        rest: { project_id: projectId },
      })
    ).toEqual(idsOf('first', 'second'));
  });

  test('one id is a set of one', async () => {
    expect(
      await listIds({ ids: [ids.third], rest: { project_id: projectId } })
    ).toEqual(idsOf('third'));
  });

  test('an unknown id is absent', async () => {
    expect(
      await listIds({
        ids: [ids.second, 'task_unknownunknown1'],
        rest: { project_id: projectId },
      })
    ).toEqual(idsOf('second'));
  });

  test('intersects with state', async () => {
    expect(
      await listIds({
        ids: [ids.second, ids.finished],
        rest: { project_id: projectId, state: 'done' },
      })
    ).toEqual(idsOf('finished'));
  });

  test('intersects with blocked', async () => {
    const named = [ids.first, ids.second, ids.blocker];
    expect(
      await listIds({
        ids: named,
        rest: { project_id: projectId, blocked: 'true' },
      })
    ).toEqual(idsOf('first'));
    expect(
      await listIds({
        ids: named,
        rest: { project_id: projectId, blocked: 'false' },
      })
    ).toEqual(idsOf('second', 'blocker'));
  });

  test('composes with order=next', async () => {
    expect(
      await listIds({
        ids: [ids.second, ids.third],
        rest: { project_id: projectId, order: 'next' },
      })
    ).toEqual(idsOf('second', 'third'));
  });

  test('pages within the set', async () => {
    const named = [ids.first, ids.second, ids.third];
    const first = await list({
      ids: named,
      rest: { project_id: projectId, limit: '2' },
    });
    expect(first.status).toBe(200);
    expect(first.body.data).toHaveLength(2);
    const next = await list({
      ids: named,
      rest: {
        project_id: projectId,
        limit: '2',
        cursor: first.body.next_cursor,
      },
    });
    expect(next.status).toBe(200);
    expect(
      [...first.body.data, ...next.body.data]
        .map((task: { id: string }) => {
          return task.id;
        })
        .sort()
    ).toEqual(idsOf('first', 'second', 'third'));
  });

  test('a cursor from another set of ids is refused', async () => {
    const first = await list({
      ids: [ids.first, ids.second, ids.third],
      rest: { project_id: projectId, limit: '2' },
    });
    const response = await list({
      ids: [ids.first],
      rest: {
        project_id: projectId,
        limit: '2',
        cursor: first.body.next_cursor,
      },
    });
    expect(response.status).toBe(400);
  });

  test('answers only the tasks the caller may read', async () => {
    expect(
      await listIds({
        ids: [ids.second, ids.elsewhere],
        token: readerToken,
      })
    ).toEqual(idsOf('second'));
  });

  test('100 ids are accepted', async () => {
    const named = [
      ids.second,
      ...Array.from({ length: 99 }, (_, index) => {
        return `task_unknown${index}`;
      }),
    ];
    expect(
      await listIds({ ids: named, rest: { project_id: projectId } })
    ).toEqual(idsOf('second'));
  });

  test('more than 100 ids is VALIDATION_FAILED', async () => {
    const response = await list({
      ids: Array.from({ length: 101 }, (_, index) => {
        return `task_unknown${index}`;
      }),
      rest: { project_id: projectId },
    });
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('VALIDATION_FAILED');
    expect(response.body.error.meta.parameter).toBe('ids');
  });

  test('an empty id is VALIDATION_FAILED', async () => {
    const response = await list({ ids: [''], rest: { project_id: projectId } });
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('VALIDATION_FAILED');
  });

  test('requires authentication', async () => {
    const response = await testClient.get(
      `/api/v1/tasks?${queryOf({ ids: [ids.first] })}`
    );
    expect(response.status).toBe(401);
  });

  test('requires tasks:ListTasks', async () => {
    const response = await list({
      ids: [ids.first],
      rest: { project_id: projectId },
      token: noPermToken,
    });
    expect(response.status).toBe(403);
  });
});
