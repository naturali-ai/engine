import { db } from 'src/db';
import { findCollectionItem } from 'src/lib/collectionItems';
import { transactCollectionItems } from 'src/lib/collectionTransact';
import { findCollectionById } from 'src/rest/v1/collectionItemAccess';

import {
  createScopedPrincipal,
  setupProjectWithUsers,
} from '../../fixtures/bootstrap';
import { createQuotaRow } from '../../fixtures/quotaSeed';
import { authenticatedTestClient, loginAs, testClient } from '../../testClient';

const PATH = '/api/v1/collections/transact';

type Operation = Record<string, unknown>;

describe('POST /api/v1/collections/transact', () => {
  let adminToken: string;
  let userToken: string;
  let projectId: string;
  let otherProjectId: string;
  let portfolios: string;
  let commits: string;
  let seq = 0;

  const createCollection = async (args: {
    project: string;
    name: string;
    schema?: object;
    token?: string;
  }): Promise<string> => {
    const response = await authenticatedTestClient(args.token ?? userToken)
      .post('/api/v1/collections')
      .send({ project_id: args.project, name: args.name, schema: args.schema });
    expect(response.status).toBe(201);
    return response.body.id;
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'colltransact',
      policyActions: ['collections:*'],
      createOtherProject: true,
      createNoPermUser: false,
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;
    projectId = setup.projectId;
    otherProjectId = setup.otherProjectId as string;
    portfolios = await createCollection({
      project: projectId,
      name: 'portfolios',
    });
    commits = await createCollection({
      project: projectId,
      name: 'commits',
      schema: { type: 'object', required: ['message'] },
    });
  }, 60_000);

  const uniqueKey = (): string => {
    seq += 1;
    return `item-${seq}`;
  };

  const transact = (operations: unknown, token = userToken) => {
    return authenticatedTestClient(token).post(PATH).send({ operations });
  };

  const itemPath = (collectionId: string, key: string) => {
    return `/api/v1/collections/${collectionId}/items/${key}`;
  };

  const getItem = (collectionId: string, key: string) => {
    return authenticatedTestClient(userToken).get(itemPath(collectionId, key));
  };

  /** A portfolio stored at version 1. */
  const seed = async (body: object = { data: { btc: 1 } }): Promise<string> => {
    const key = uniqueKey();
    const response = await authenticatedTestClient(userToken)
      .put(itemPath(portfolios, key))
      .send(body);
    expect(response.status).toBe(201);
    return key;
  };

  const put = (key: string, fields: Operation = {}): Operation => {
    return {
      type: 'put',
      collection_id: portfolios,
      key,
      data: { btc: 2 },
      ...fields,
    };
  };

  const commit = (key: string, fields: Operation = {}): Operation => {
    return {
      type: 'create',
      collection_id: commits,
      key,
      data: { message: 'swap' },
      ...fields,
    };
  };

  test('writes items of two collections and answers them in order', async () => {
    const key = await seed();
    const response = await transact([
      commit(key),
      put(key, { expected_version: 1 }),
    ]);

    expect(response.status).toBe(200);
    expect(response.body.results).toMatchObject([
      {
        type: 'create',
        item: { collection_id: commits, key, version: 1 },
      },
      {
        type: 'put',
        item: {
          collection_id: portfolios,
          key,
          version: 2,
          data: { btc: 2 },
        },
      },
    ]);
    const stored = await getItem(portfolios, key);
    expect(response.body.results[1].item).toEqual(stored.body);
    expect((await getItem(commits, key)).status).toBe(200);
  });

  test('merges, deletes and checks', async () => {
    const merged = await seed({ data: { btc: 1, eth: 2 }, tags: { a: '1' } });
    const deleted = await seed();
    const checked = await seed();
    const response = await transact([
      {
        type: 'patch',
        collection_id: portfolios,
        key: merged,
        data: { btc: null, sol: 3 },
      },
      {
        type: 'delete',
        collection_id: portfolios,
        key: deleted,
        expected_version: 1,
      },
      {
        type: 'check',
        collection_id: portfolios,
        key: checked,
        expected_version: 1,
      },
    ]);

    expect(response.status).toBe(200);
    expect(response.body.results).toMatchObject([
      { item: { data: { eth: 2, sol: 3 }, tags: { a: '1' }, version: 2 } },
      { type: 'delete', item: null },
      { type: 'check', item: { version: 1 } },
    ]);
    expect((await getItem(portfolios, deleted)).status).toBe(404);
    expect((await getItem(portfolios, checked)).body.version).toBe(1);
  });

  test('a put with no expected_version creates a free key', async () => {
    const key = uniqueKey();
    const response = await transact([put(key, { tags: { a: '1' } })]);
    expect(response.status).toBe(200);
    expect(response.body.results[0].item).toMatchObject({
      key,
      version: 1,
      tags: { a: '1' },
    });
  });

  describe('a refused operation writes nothing', () => {
    const refusals: Array<{
      name: string;
      operation: (key: string) => Operation;
      status: number;
      code: string;
      meta?: object;
    }> = [
      {
        name: 'a stale expected_version',
        operation: (key) => {
          return put(key, { expected_version: 7 });
        },
        status: 409,
        code: 'VERSION_CONFLICT',
        meta: { current_version: 1, expected_version: 7 },
      },
      {
        name: 'a create of an existing key',
        operation: (key) => {
          return { ...put(key), type: 'create' };
        },
        status: 409,
        code: 'VERSION_CONFLICT',
        meta: { current_version: 1 },
      },
      {
        name: 'a stale check',
        operation: (key) => {
          return {
            type: 'check',
            collection_id: portfolios,
            key,
            expected_version: 2,
          };
        },
        status: 409,
        code: 'VERSION_CONFLICT',
      },
      {
        name: 'a merge of a missing item',
        operation: () => {
          return {
            type: 'patch',
            collection_id: portfolios,
            key: 'missing',
            data: {},
          };
        },
        status: 404,
        code: 'RESOURCE_NOT_FOUND',
      },
      {
        name: 'a precondition on a free key',
        operation: () => {
          return put('missing', { expected_version: 1 });
        },
        status: 404,
        code: 'RESOURCE_NOT_FOUND',
      },
      {
        name: 'data breaking the schema',
        operation: () => {
          return commit('unschematic', { data: {} });
        },
        status: 400,
        code: 'VALIDATION_FAILED',
      },
      {
        name: 'data over 64 KB',
        operation: (key) => {
          return put(key, { data: { blob: 'x'.repeat(65 * 1024) } });
        },
        status: 400,
        code: 'VALIDATION_FAILED',
      },
      {
        name: 'an unknown collection',
        operation: (key) => {
          return put(key, { collection_id: 'coll_missing' });
        },
        status: 404,
        code: 'RESOURCE_NOT_FOUND',
      },
    ];

    test.each(refusals)('$name', async ({ operation, status, code, meta }) => {
      const target = await seed();
      const created = uniqueKey();
      const response = await transact([commit(created), operation(target)]);

      expect(response.status).toBe(status);
      expect(response.body.error.code).toBe(code);
      expect(response.body.error.meta).toMatchObject({
        operation_index: 1,
        ...meta,
      });
      expect((await getItem(commits, created)).status).toBe(404);
      expect((await getItem(portfolios, target)).body).toMatchObject({
        version: 1,
        data: { btc: 1 },
      });
    });
  });

  test('of two batches on one version, one is stored whole and one refused', async () => {
    const key = await seed();
    const left = uniqueKey();
    const right = uniqueKey();
    const responses = await Promise.all([
      transact([put(key, { expected_version: 1 }), commit(left)]),
      transact([commit(right), put(key, { expected_version: 1 })]),
    ]);

    expect(
      responses
        .map(({ status }) => {
          return status;
        })
        .sort()
    ).toEqual([200, 409]);
    const stored = await Promise.all([
      getItem(commits, left),
      getItem(commits, right),
    ]);
    expect(
      stored.map(({ status }) => {
        return status;
      })
    ).toEqual(
      responses.map(({ status }) => {
        return status === 200 ? 200 : 404;
      })
    );
    expect((await getItem(portfolios, key)).body.version).toBe(2);
  });

  test('batches naming the same items in opposite order do not deadlock', async () => {
    const stored = [await seed(), await seed()];
    const free = [uniqueKey(), uniqueKey()];
    const operations = [...stored, ...free].map((key) => {
      return put(key);
    });
    const responses = await Promise.all(
      [0, 1, 2, 3, 4, 5].map((i) => {
        return transact(i % 2 ? operations : [...operations].reverse());
      })
    );
    const statuses = responses.map(({ status }) => {
      return status;
    });
    expect(statuses).toContain(200);
    expect(
      statuses.filter((status) => {
        return status !== 200 && status !== 409;
      })
    ).toEqual([]);
  });

  /** Resolves once a session of this database waits for a row lock. */
  const untilBlocked = async (): Promise<void> => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const [rows] = await db.sequelize.query(
        `SELECT 1 FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock'`
      );
      if (rows.length > 0) return;
      await new Promise((resolve) => {
        setTimeout(resolve, 25);
      });
    }
    throw new Error('no session waited for a lock');
  };

  test('a key taken by a write still in flight refuses the batch whole', async () => {
    const existing = await seed();
    const key = uniqueKey();
    const { collection } = await findCollectionById(portfolios);
    const rival = await db.sequelize.transaction();
    await db.CollectionItem.create(
      { collectionId: collection.id, key, data: { rival: true }, tags: null },
      { transaction: rival }
    );
    const pending = Promise.resolve(transact([put(existing), put(key)]));
    try {
      await untilBlocked();
    } finally {
      await rival.commit();
    }

    const response = await pending;
    expect(response.status).toBe(409);
    expect(response.body.error).toMatchObject({
      code: 'VERSION_CONFLICT',
      meta: { operation_index: 1, current_version: 1 },
    });
    expect((await getItem(portfolios, existing)).body.version).toBe(1);
    expect((await getItem(portfolios, key)).body.data).toEqual({ rival: true });
  });

  test('an item recreated after its authorization is refused at the same version', async () => {
    const key = await seed({ data: {}, tags: { owner: 'me' } });
    const { collection } = await findCollectionById(portfolios);
    const stored = await findCollectionItem({ collection, key });
    const user = authenticatedTestClient(userToken);
    expect((await user.delete(itemPath(portfolios, key))).status).toBe(204);
    const recreated = await user
      .put(itemPath(portfolios, key))
      .send({ data: {}, tags: { owner: 'them' } });
    expect(recreated.body.version).toBe(1);

    await expect(
      transactCollectionItems({
        operations: [
          {
            index: 0,
            type: 'delete',
            collectionId: portfolios,
            key,
            data: undefined,
            tags: undefined,
            expectedVersion: 1,
            collection,
            stored,
          },
        ],
      })
    ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    expect((await getItem(portfolios, key)).body.tags).toEqual({
      owner: 'them',
    });
  });

  test('a batch sent again does not create its item twice', async () => {
    const key = uniqueKey();
    expect((await transact([commit(key)])).status).toBe(200);
    const again = await transact([commit(key)]);
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('VERSION_CONFLICT');
  });

  describe('a malformed batch is 400', () => {
    const of = (fields: Operation): Operation[] => {
      return [{ collection_id: portfolios, key: 'k', ...fields }];
    };
    test.each<[string, () => unknown]>([
      [
        'no operations',
        () => {
          return undefined;
        },
      ],
      [
        'an empty list',
        () => {
          return [];
        },
      ],
      [
        'more than 25',
        () => {
          return Array.from({ length: 26 }, (_, i) => {
            return put(`many-${i}`);
          });
        },
      ],
      [
        'an operation that is not an object',
        () => {
          return ['put'];
        },
      ],
      [
        'an unknown type',
        () => {
          return of({ type: 'upsert', data: {} });
        },
      ],
      [
        'one item twice',
        () => {
          return [put('twice'), put('twice')];
        },
      ],
      [
        'a check without expected_version',
        () => {
          return of({ type: 'check' });
        },
      ],
      [
        'a create with expected_version',
        () => {
          return of({ type: 'create', data: {}, expected_version: 1 });
        },
      ],
      [
        'a put without data',
        () => {
          return of({ type: 'put' });
        },
      ],
      [
        'a delete with data',
        () => {
          return of({ type: 'delete', data: {} });
        },
      ],
      [
        'a key that is not one',
        () => {
          return [put('not a key')];
        },
      ],
      [
        'a missing collection_id',
        () => {
          return [put('k', { collection_id: undefined })];
        },
      ],
      [
        'system_tags',
        () => {
          return [put('k', { system_tags: { a: '1' } })];
        },
      ],
    ])('%s', async (_name, operations) => {
      const response = await transact(operations());
      expect(response.status).toBe(400);
      expect(response.body.error.code).toBe('VALIDATION_FAILED');
    });
  });

  test('refuses collections of two projects', async () => {
    const foreign = await createCollection({
      project: otherProjectId,
      name: 'foreign',
      token: adminToken,
    });
    const key = uniqueKey();
    const response = await transact(
      [put(key), put(key, { collection_id: foreign })],
      adminToken
    );
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('VALIDATION_FAILED');
    expect((await getItem(portfolios, key)).status).toBe(404);

    const scoped = await createScopedPrincipal({
      adminToken,
      projectId,
      username: 'transactscoped',
      actions: ['collections:*'],
    });
    const hidden = await transact(
      [put(key, { collection_id: foreign })],
      scoped
    );
    expect(hidden.status).toBe(404);
  });

  test('the storage cap counts the sum of the batch', async () => {
    const project = await db.Project.findOne({
      where: { publicId: projectId },
    });
    const projectInternalId = project!.id as number;
    const quota = {
      projectInternalId,
      scope: 'project',
      metric: 'storage_bytes',
      window: 'current',
      limit: 60,
    } as const;
    await createQuotaRow(quota);
    try {
      const data = { note: 'x'.repeat(30) };
      const alone = await transact([put(uniqueKey(), { data })]);
      expect(alone.status).toBe(200);
      const key = uniqueKey();
      const both = await transact([
        put(key, { data }),
        put(uniqueKey(), { data }),
      ]);
      expect(both.status).toBe(409);
      expect(both.body.error.code).toBe('QUOTA_STORAGE_EXCEEDED');
      expect((await getItem(portfolios, key)).status).toBe(404);
    } finally {
      await db.Quota.destroy({
        where: { projectId: projectInternalId, metric: 'storage_bytes' },
      });
    }
  });

  describe('authorization', () => {
    const principal = (username: string, actions: string[]) => {
      return createScopedPrincipal({
        adminToken,
        projectId,
        username,
        actions,
      });
    };

    test('401 with no credential', async () => {
      const response = await testClient.post(PATH).send({ operations: [] });
      expect(response.status).toBe(401);
    });

    test('each operation needs its own action, and one refused writes nothing', async () => {
      const token = await principal('transactputter', [
        'collections:GetCollectionItem',
        'collections:PutCollectionItem',
      ]);
      const target = await seed();
      const key = uniqueKey();
      const refused = await transact(
        [put(key), { type: 'delete', collection_id: portfolios, key: target }],
        token
      );
      expect(refused.status).toBe(403);
      expect(refused.body.error.code).toBe('FORBIDDEN');
      expect(refused.body.error.meta.operation_index).toBe(1);
      expect((await getItem(portfolios, key)).status).toBe(404);
      expect((await transact([put(key)], token)).status).toBe(200);
    });

    test('a check needs the item read', async () => {
      const token = await principal('transactblind', [
        'collections:PutCollectionItem',
      ]);
      const key = await seed();
      const response = await transact(
        [
          {
            type: 'check',
            collection_id: portfolios,
            key,
            expected_version: 1,
          },
        ],
        token
      );
      expect([403, 404]).toContain(response.status);
    });

    /** A user who reads items, and may do what `statement` allows. */
    const conditioned = async (args: {
      username: string;
      condition: object;
    }) => {
      const { username, condition } = args;
      const admin = authenticatedTestClient(adminToken);
      const password = `${username}pass`;
      const user = await admin
        .post('/api/v1/users')
        .send({ username, password });
      const policy = await admin.post('/api/v1/policies').send({
        document: {
          statement: [
            { effect: 'Allow', action: ['collections:GetCollectionItem'] },
            { effect: 'Allow', action: ['collections:*'], condition },
          ],
        },
      });
      expect(policy.status).toBe(201);
      await admin
        .put(`/api/v1/users/${user.body.id}/policies`)
        .send({ policy_ids: [policy.body.id] });
      return loginAs(username, password);
    };

    test('a request tag of one operation does not stand for another', async () => {
      const token = await conditioned({
        username: 'transactreqtag',
        condition: { StringEquals: { 'iam:RequestTag/env': 'a' } },
      });
      const tagged = put(uniqueKey(), { tags: { env: 'a' } });
      expect((await transact([tagged], token)).status).toBe(200);
      const response = await transact(
        [put(uniqueKey(), { tags: { env: 'a' } }), put(uniqueKey())],
        token
      );
      expect(response.status).toBe(403);
      expect(response.body.error.meta.operation_index).toBe(1);
    });

    test('an item is judged on its stored tags and on the ones it will hold', async () => {
      const token = await conditioned({
        username: 'transactrestag',
        condition: { StringEquals: { 'iam:ResourceTag/owner': 'me' } },
      });
      const mine = await seed({ data: {}, tags: { owner: 'me' } });
      const theirs = await seed({ data: {}, tags: { owner: 'them' } });
      expect((await transact([put(mine)], token)).status).toBe(200);
      const away = await transact(
        [put(mine, { tags: { owner: 'them' } })],
        token
      );
      expect(away.status).toBe(403);
      const taken = await transact(
        [put(theirs, { tags: { owner: 'me' } })],
        token
      );
      expect(taken.status).toBe(403);
    });
  });
});
