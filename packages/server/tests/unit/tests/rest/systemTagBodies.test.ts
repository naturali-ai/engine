import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient } from '../../testClient';

const PREFIX_ENV = 'NATURALI_ENGINE_SYSTEM_TAG_PREFIX';

const STATES = [{ name: 'todo', initial: true }, { name: 'done' }];
const TRANSITIONS = [{ name: 'finish', from: ['todo'], to: 'done' }];

type Response = {
  status: number;
  body: {
    id?: string;
    key?: string;
    error?: {
      code: string;
      meta?: { keys?: string[]; unknown_fields?: string[] };
    };
  };
};

/**
 * The create and update body of every tagged resource carries `system_tags`
 * for an unrestricted credential, held to the `system-tags` write's rules: a
 * key outside the deployment's prefix is `400`, any other credential naming it
 * is `400` as for an undeclared field, and the body's keys replace the
 * record's prefixed keys.
 */
describe('system_tags in a create or update body', () => {
  let adminToken: string;
  let userToken: string;
  let projectId: string;
  let previousPrefix: string | undefined;
  const ids: Record<string, string> = {};

  const as = (token: string) => {
    return authenticatedTestClient(token);
  };

  const unique = () => {
    return crypto.randomUUID();
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'systagbody',
      policyActions: ['*'],
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;
    projectId = setup.projectId;

    const provider = await as(adminToken).post('/api/v1/ai-providers').send({
      project_id: projectId,
      name: 'systagbody provider',
      provider: 'ollama',
      default_model: 'llama3.2',
    });
    const agent = await as(adminToken).post('/api/v1/agents').send({
      project_id: projectId,
      name: 'systagbody agent',
      ai_provider_id: provider.body.id,
    });
    ids.agent = agent.body.id;

    const created = await Promise.all([
      as(userToken).post('/api/v1/sessions').send({ agent_id: ids.agent }),
      as(userToken)
        .post('/api/v1/documents')
        .send({ project_id: projectId, content: 'doc', path: '/stb/doc.md' }),
      as(userToken)
        .post('/api/v1/memory-stores')
        .send({ project_id: projectId, name: 'stb store' }),
      as(userToken)
        .post('/api/v1/actors')
        .send({ project_id: projectId, name: 'stb actor' }),
      as(userToken)
        .post('/api/v1/conversations')
        .send({ project_id: projectId }),
      as(userToken)
        .post('/api/v1/files/upload/base64')
        .send({
          project_id: projectId,
          content: Buffer.from('file').toString('base64'),
          filename: 'stb.txt',
          content_type: 'text/plain',
        }),
      as(userToken)
        .post('/api/v1/collections')
        .send({ project_id: projectId, name: 'stb' }),
      as(userToken).post('/api/v1/workflows').send({
        project_id: projectId,
        name: 'stb flow',
        states: STATES,
        transitions: TRANSITIONS,
      }),
    ]);
    [
      ids.session,
      ids.document,
      ids.store,
      ids.actor,
      ids.conversation,
      ids.file,
      ids.collection,
      ids.workflow,
    ] = created.map((response) => {
      expect(response.status).toBeLessThan(300);
      return response.body.id as string;
    });

    const [memory, item, task] = await Promise.all([
      as(userToken)
        .post('/api/v1/memories')
        .send({ memory_store_id: ids.store, content: 'stb memory' }),
      as(userToken)
        .put(`/api/v1/collections/${ids.collection}/items/k1`)
        .send({ data: { n: 1 } }),
      as(userToken).post('/api/v1/tasks').send({
        project_id: projectId,
        workflow_id: ids.workflow,
        title: 'stb task',
      }),
    ]);
    for (const response of [memory, item, task]) {
      expect(response.status).toBeLessThan(300);
    }
    ids.memory = memory.body.id;
    ids.task = task.body.id;
  }, 120_000);

  beforeEach(() => {
    previousPrefix = process.env[PREFIX_ENV];
    process.env[PREFIX_ENV] = 'platform_';
  });

  afterEach(() => {
    if (previousPrefix === undefined) delete process.env[PREFIX_ENV];
    else process.env[PREFIX_ENV] = previousPrefix;
  });

  type Write = {
    name: string;
    write: (args: {
      token: string;
      systemTags?: Record<string, unknown>;
    }) => PromiseLike<Response>;
    /** The written record's path, read back with `GET`. */
    record: (response: Response) => string;
  };

  const createdAt = (collection: string) => {
    return (response: Response) => {
      return `/api/v1/${collection}/${response.body.id}`;
    };
  };

  const CREATES: Write[] = [
    {
      name: 'POST /actors',
      write: ({ token, systemTags }) => {
        return as(token).post('/api/v1/actors').send({
          project_id: projectId,
          name: unique(),
          system_tags: systemTags,
        });
      },
      record: createdAt('actors'),
    },
    {
      name: 'PUT /collections/:id/items/:key',
      write: ({ token, systemTags }) => {
        return as(token)
          .put(`/api/v1/collections/${ids.collection}/items/${unique()}`)
          .send({ data: { n: 1 }, system_tags: systemTags });
      },
      record: (response) => {
        return `/api/v1/collections/${ids.collection}/items/${response.body.key}`;
      },
    },
    {
      name: 'POST /conversations',
      write: ({ token, systemTags }) => {
        return as(token)
          .post('/api/v1/conversations')
          .send({ project_id: projectId, system_tags: systemTags });
      },
      record: createdAt('conversations'),
    },
    {
      name: 'POST /documents',
      write: ({ token, systemTags }) => {
        return as(token)
          .post('/api/v1/documents')
          .send({
            project_id: projectId,
            content: 'x',
            path: `/stb/${unique()}.md`,
            system_tags: systemTags,
          });
      },
      record: createdAt('documents'),
    },
    {
      name: 'POST /documents/ingest',
      write: async ({ token, systemTags }) => {
        const file = await as(adminToken)
          .post('/api/v1/files/upload/base64')
          .send({
            project_id: projectId,
            content: Buffer.from(unique()).toString('base64'),
            filename: `${unique()}.txt`,
            content_type: 'text/plain',
          });
        return as(token)
          .post('/api/v1/documents/ingest?wait=true')
          .send({
            project_id: projectId,
            file_id: file.body.id,
            path_prefix: `/stb/${unique()}/`,
            system_tags: systemTags,
          });
      },
      record: createdAt('documents'),
    },
    {
      name: 'POST /files',
      write: ({ token, systemTags }) => {
        return as(token)
          .post('/api/v1/files')
          .send({
            project_id: projectId,
            filename: `${unique()}.txt`,
            system_tags: systemTags,
          });
      },
      record: createdAt('files'),
    },
    {
      name: 'POST /files/upload/base64',
      write: ({ token, systemTags }) => {
        return as(token)
          .post('/api/v1/files/upload/base64')
          .send({
            project_id: projectId,
            content: Buffer.from('x').toString('base64'),
            filename: `${unique()}.txt`,
            content_type: 'text/plain',
            system_tags: systemTags,
          });
      },
      record: createdAt('files'),
    },
    {
      name: 'POST /memories',
      // Every write in a store is a duplicate under the constant test
      // embedding, so each lands in a store of its own.
      write: async ({ token, systemTags }) => {
        const store = await as(adminToken)
          .post('/api/v1/memory-stores')
          .send({ project_id: projectId, name: unique() });
        return as(token).post('/api/v1/memories').send({
          memory_store_id: store.body.id,
          content: unique(),
          system_tags: systemTags,
        });
      },
      record: createdAt('memories'),
    },
    {
      name: 'POST /memory-stores',
      write: ({ token, systemTags }) => {
        return as(token).post('/api/v1/memory-stores').send({
          project_id: projectId,
          name: unique(),
          system_tags: systemTags,
        });
      },
      record: createdAt('memory-stores'),
    },
    {
      name: 'POST /sessions',
      write: ({ token, systemTags }) => {
        return as(token)
          .post('/api/v1/sessions')
          .send({ agent_id: ids.agent, system_tags: systemTags });
      },
      record: createdAt('sessions'),
    },
    {
      name: 'POST /sessions/:id/fork',
      write: ({ token, systemTags }) => {
        return as(token)
          .post(`/api/v1/sessions/${ids.session}/fork`)
          .send({ system_tags: systemTags });
      },
      record: createdAt('sessions'),
    },
    {
      name: 'POST /tasks',
      write: ({ token, systemTags }) => {
        return as(token).post('/api/v1/tasks').send({
          project_id: projectId,
          workflow_id: ids.workflow,
          title: unique(),
          system_tags: systemTags,
        });
      },
      record: createdAt('tasks'),
    },
    {
      name: 'POST /workflows',
      write: ({ token, systemTags }) => {
        return as(token).post('/api/v1/workflows').send({
          project_id: projectId,
          name: unique(),
          states: STATES,
          transitions: TRANSITIONS,
          system_tags: systemTags,
        });
      },
      record: createdAt('workflows'),
    },
  ];

  const updateOf = (args: {
    name: string;
    method: 'patch' | 'put';
    path: () => string;
    body?: () => Record<string, unknown>;
  }): Write => {
    return {
      name: args.name,
      write: ({ token, systemTags }) => {
        return as(token)
          [args.method](args.path())
          .send({ ...args.body?.(), system_tags: systemTags });
      },
      record: () => {
        return args.path().replace(/\/metadata$/, '');
      },
    };
  };

  const UPDATES: Write[] = [
    updateOf({
      name: 'PATCH /actors/:id',
      method: 'patch',
      path: () => {
        return `/api/v1/actors/${ids.actor}`;
      },
    }),
    updateOf({
      name: 'PATCH /collections/:id/items/:key',
      method: 'patch',
      path: () => {
        return `/api/v1/collections/${ids.collection}/items/k1`;
      },
    }),
    updateOf({
      name: 'PATCH /conversations/:id',
      method: 'patch',
      path: () => {
        return `/api/v1/conversations/${ids.conversation}`;
      },
      body: () => {
        return { name: unique() };
      },
    }),
    updateOf({
      name: 'PATCH /documents/:id',
      method: 'patch',
      path: () => {
        return `/api/v1/documents/${ids.document}`;
      },
    }),
    updateOf({
      name: 'PATCH /files/:id/metadata',
      method: 'patch',
      path: () => {
        return `/api/v1/files/${ids.file}/metadata`;
      },
    }),
    updateOf({
      name: 'PUT /memories/:id',
      method: 'put',
      path: () => {
        return `/api/v1/memories/${ids.memory}`;
      },
    }),
    updateOf({
      name: 'PUT /memory-stores/:id',
      method: 'put',
      path: () => {
        return `/api/v1/memory-stores/${ids.store}`;
      },
    }),
    updateOf({
      name: 'PATCH /sessions/:id',
      method: 'patch',
      path: () => {
        return `/api/v1/sessions/${ids.session}`;
      },
    }),
    updateOf({
      name: 'PATCH /tasks/:id',
      method: 'patch',
      path: () => {
        return `/api/v1/tasks/${ids.task}`;
      },
    }),
    updateOf({
      name: 'PATCH /workflows/:id',
      method: 'patch',
      path: () => {
        return `/api/v1/workflows/${ids.workflow}`;
      },
    }),
  ];

  const readSystemTags = async (path: string) => {
    const response = await as(adminToken).get(path);
    expect(response.status).toBe(200);
    return response.body.system_tags as Record<string, string>;
  };

  describe.each([...CREATES, ...UPDATES])('$name', ({ write, record }) => {
    test('an unrestricted credential stores the prefixed keys', async () => {
      const response = await write({
        token: adminToken,
        systemTags: { platform_product: 'devanity' },
      });

      expect(response.status).toBeLessThan(300);
      expect(await readSystemTags(record(response))).toMatchObject({
        platform_product: 'devanity',
      });
    });

    test('a key outside the prefix is 400, naming it', async () => {
      const response = await write({
        token: adminToken,
        systemTags: { platform_product: 'devanity', team: 'red' },
      });

      expect(response.status).toBe(400);
      expect(response.body.error?.code).toBe('VALIDATION_FAILED');
      expect(response.body.error?.meta?.keys).toEqual(['team']);
    });

    test('a tenant credential naming it is 400, as an undeclared field', async () => {
      const allowed = await write({ token: userToken });
      expect(allowed.status).toBeLessThan(300);

      const response = await write({
        token: userToken,
        systemTags: { platform_product: 'devanity' },
      });

      expect(response.status).toBe(400);
      expect(response.body.error?.code).toBe('VALIDATION_FAILED');
      expect(response.body.error?.meta?.unknown_fields).toEqual([
        'system_tags',
      ]);
    });
  });

  describe.each(UPDATES)('$name', ({ write, record }) => {
    test("replaces the record's prefixed keys", async () => {
      const path = record({ status: 200, body: {} });
      const stamped = await as(adminToken)
        .put(`${path}/system-tags`)
        .send({ platform_product: 'devanity', platform_tier: 'pro' });
      expect(stamped.status).toBe(200);

      const response = await write({
        token: adminToken,
        systemTags: { platform_product: 'track' },
      });

      expect(response.status).toBeLessThan(300);
      const stored = await readSystemTags(path);
      expect(stored.platform_product).toBe('track');
      expect(stored).not.toHaveProperty('platform_tier');
    });
  });
});
