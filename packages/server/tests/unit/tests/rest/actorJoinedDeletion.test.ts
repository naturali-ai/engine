import { db } from 'src/db';

import {
  joinActors,
  startUnionProject,
  type UnionProject,
} from '../../fixtures/actorUnions';
import { createScopedPrincipal } from '../../fixtures/bootstrap';
import { authenticatedTestClient, loginAs } from '../../testClient';

/**
 * Deleting through the id of an actor joined into another is refused on every
 * path that deletes one, and tells only a caller who may delete the staying
 * actor which one that is.
 */

type Client = ReturnType<typeof authenticatedTestClient>;

let project: UnionProject;

beforeAll(async () => {
  process.env.ACTOR_UNION_WORKER_DISABLED = 'true';
  project = await startUnionProject({ prefix: 'joineddelete' });
});

afterAll(async () => {
  delete process.env.ACTOR_UNION_WORKER_DISABLED;
  await project.close();
});

const joinedPair = async () => {
  const [from, into] = [await project.actor(), await project.actor()];
  await joinActors({ from, into, shape: 'accounts' });
  return { from, into };
};

const stored = (...ids: string[]) => {
  return db.Actor.count({ where: { publicId: ids } });
};

const refusalNaming = (into: string) => {
  return {
    code: 'ACTOR_JOINED',
    message: expect.stringContaining(into),
    meta: { actor_id: into },
  };
};

/** A user whose policy on actors reaches these alone. */
const callerReaching = async (args: {
  username: string;
  actorIds: string[];
  actions?: string[];
}): Promise<Client> => {
  const { username } = args;
  await createScopedPrincipal({
    adminToken: project.adminToken,
    projectId: project.projectId,
    username,
    actions: ['projects:GetProject'],
  });
  const users = await project.api().get('/api/v1/users?limit=100');
  const user = users.body.data.find((row: { username: string }) => {
    return row.username === username;
  });
  const policy = await project.created('/api/v1/policies', {
    document: {
      statement: [
        {
          effect: 'Allow',
          action: ['actors:DeleteActor'],
          resource: args.actorIds.map((id) => {
            return `srn:project/${project.projectId}/actor/${id}`;
          }),
        },
        ...(args.actions ? [{ effect: 'Allow', action: args.actions }] : []),
      ],
    },
  });
  await project
    .api()
    .put(`/api/v1/users/${user.id}/policies`)
    .send({ policy_ids: [policy.id] });
  return authenticatedTestClient(await loginAs(username, `${username}pass`));
};

describe('DELETE /actors/{actor_id}', () => {
  test('is refused by the id that went, naming the one that stays, and deletes nothing', async () => {
    const { from, into } = await joinedPair();
    const memoryId = await project.memory(into);

    const res = await project.api().delete(`/api/v1/actors/${from}`);

    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject(refusalNaming(into));
    expect(await stored(from, into)).toBe(2);
    expect(await db.Memory.count({ where: { publicId: memoryId } })).toBe(1);
  });

  test('is refused however the id is encoded', async () => {
    const { from, into } = await joinedPair();
    const encoded = `%${from.charCodeAt(0).toString(16)}${from.slice(1)}`;
    const res = await project.api().delete(`/api/v1/actors/${encoded}`);
    expect(res.status).toBe(409);
    expect(await stored(from, into)).toBe(2);
  });

  test('by the staying actor’s id deletes it and the one that leads to it', async () => {
    const { from, into } = await joinedPair();
    const res = await project.api().delete(`/api/v1/actors/${into}`);
    expect(res.status).toBe(200);
    expect(await stored(from, into)).toBe(0);
  });

  test('answers a caller who may not delete the staying actor as for any other, without its id', async () => {
    const { from, into } = await joinedPair();
    const stranger = await project.actor();
    const caller = await callerReaching({
      username: 'joinedold',
      actorIds: [from],
    });
    const encoded = `%${from.charCodeAt(0).toString(16)}${from.slice(1)}`;

    const other = await caller.delete(`/api/v1/actors/${stranger}`);
    for (const id of [from, encoded]) {
      const res = await caller.delete(`/api/v1/actors/${id}`);
      expect(res.status).toBe(other.status);
      expect(JSON.stringify(res.body)).not.toContain(into);
      expect(JSON.stringify(res.body).replaceAll(from, stranger)).toBe(
        JSON.stringify(other.body)
      );
    }
    const read = await caller.get(`/api/v1/actors/${from}`);
    expect(read.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(read.body)).not.toContain(into);
    expect(await stored(from, into)).toBe(2);
  });
});

test('the MCP tool is refused the same way', async () => {
  const { from, into } = await joinedPair();
  const res = await project
    .api()
    .post('/mcp')
    .set('Content-Type', 'application/json')
    .set('Accept', 'application/json, text/event-stream')
    .send({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'call',
        arguments: { name: 'delete-actor', arguments: { actor_id: from } },
      },
    });
  expect(res.body.result.isError).toBe(true);
  expect(JSON.stringify(res.body.result)).toContain('ACTOR_JOINED');
  expect(JSON.stringify(res.body.result)).toContain(into);
  expect(await stored(from, into)).toBe(2);
});

describe('a formation holding the actor that went', () => {
  const template = (resources: Record<string, unknown>) => {
    return { template: { resources } };
  };
  const store = (name: string) => {
    return { Store: { type: 'memory_store', properties: { name } } };
  };

  const deployed = async (name: string) => {
    const person = { type: 'actor', properties: { name } };
    const formation = await project.created('/api/v1/formations', {
      project_id: project.projectId,
      name,
      ...template({ ...store(name), Person: person }),
    });
    const rows = formation.resources as Record<string, string>[];
    const from = rows.find((row) => {
      return row.logical_id === 'Person';
    })!.physical_resource_id;
    const into = await project.actor();
    await joinActors({ from, into, shape: 'accounts' });
    return { id: formation.id, from, into, without: template(store(name)) };
  };

  test('is not torn down, and stays whole', async () => {
    const { from, id, into } = await deployed('joined-teardown');
    const res = await project.api().delete(`/api/v1/formations/${id}`);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(res.body)).toContain('ACTOR_JOINED');
    expect(await stored(from, into)).toBe(2);
    const { body } = await project.api().get(`/api/v1/formations/${id}`);
    expect(body.status).toBe('active');
  });

  test('keeps it when its template drops it, as the plan says', async () => {
    const { from, id, into, without } = await deployed('joined-orphan');
    const plan = await project
      .api()
      .post('/api/v1/formations/plan')
      .send({
        project_id: project.projectId,
        formation_id: id,
        ...without,
      });
    expect(
      plan.body.changes.find((change: { logical_id: string }) => {
        return change.logical_id === 'Person';
      }).deletion_blocker
    ).toMatchObject(refusalNaming(into));

    const res = await project
      .api()
      .put(`/api/v1/formations/${id}`)
      .send(without);
    expect(res.body.error.meta.failures[0].error).toMatchObject(
      refusalNaming(into)
    );
    expect(await stored(from, into)).toBe(2);
  });

  test('asks permission on the staying actor, and never names it to a caller without it', async () => {
    const { from, id, into, without } = await deployed('joined-denied');
    const caller = await callerReaching({
      username: 'joinedformer',
      actorIds: [from],
      actions: ['formations:*', 'memories:*', 'projects:GetProject'],
    });

    const plan = await caller.post('/api/v1/formations/plan').send({
      project_id: project.projectId,
      formation_id: id,
      ...without,
    });
    expect(plan.status).toBe(200);
    expect(plan.body.unauthorized_actions).toHaveLength(1);
    const put = await caller.put(`/api/v1/formations/${id}`).send(without);
    const gone = await caller.delete(`/api/v1/formations/${id}`);
    expect([put.status, gone.status]).toEqual([403, 403]);
    for (const { body } of [plan, put, gone]) {
      expect(JSON.stringify(body)).not.toContain(into);
    }
    expect(await stored(from, into)).toBe(2);
  });
});
