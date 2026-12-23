import { db } from 'src/db';

import { installEmbeddingStub } from '../../embeddingStub';
import { authenticatedTestClient, loginAs, testClient } from '../../testClient';

/**
 * A vector search measures every selected vector when the count of the rows it
 * selects is at most `KNOWLEDGE_EXACT_SEARCH_MAX_ROWS`, and leaves the choice
 * between that and a walk of the HNSW index to the planner when it is more.
 *
 * The index proposes its `ef_search` nearest rows *before* the query's own
 * filters run, so a scope behind a crowd of nearer rows is where a wrong walk
 * comes back short, or answers with a row its caller may not read. `CROWD_SIZE`
 * rows of another project, all nearer the query than any row under test, stand
 * in front of every search here.
 *
 * The database defaults push the planner to the index wherever one can answer
 * the ordering, so an exact path is the search's choice and never the
 * planner's. The candidate list is an unusual size, so a search that sets its
 * own shows. They are a database default *and* set on the current session:
 * nothing here controls which pooled connection a request runs on.
 */
const dim = Number(process.env.EMBEDDING_DIMENSIONS);

const EF_SEARCH = 50;
/** More rows than the candidate list holds. */
const CROWD_SIZE = 200;

/** A unit vector `degrees` away from the query, which sits at zero. */
const at = (degrees: number): number[] => {
  const vector = new Array<number>(dim).fill(0);
  vector[0] = Math.cos((degrees * Math.PI) / 180);
  vector[1] = Math.sin((degrees * Math.PI) / 180);
  return vector;
};

const cosine = (degrees: number): number => {
  return Math.cos((degrees * Math.PI) / 180);
};

/** Each fixture text names its own place: `… @50`. The query names none. */
installEmbeddingStub({
  embed: (input) => {
    return at(Number(/@(\d+)/.exec(input)?.[1] ?? 0));
  },
});

/** Shares no token with a fixture, so the vector channel alone answers. */
const QUERY = 'zebra';
/** In every fixture under test. */
const TOKEN = 'KESTREL';

/** Thirty degrees apart: a write closer than that supersedes its neighbour. */
const DEGREES = [20, 50, 80];
/** The fixture the restricted caller may not read: nearer than one it may. */
const PRIVATE_DEGREES = 50;

const tagsAt = (degrees: number) => {
  return { env: degrees === PRIVATE_DEGREES ? 'private' : 'public' };
};

type Path = 'exact' | 'index';

/** `rows` is what the search selects; the threshold sits either side of it. */
const usePath = (args: { path: Path; rows: number }) => {
  process.env.KNOWLEDGE_EXACT_SEARCH_MAX_ROWS = String(
    args.path === 'exact' ? args.rows : args.rows - 1
  );
};

const forceIndexLeaningPlanner = async () => {
  const database = db.sequelize.getDatabaseName();
  for (const statement of [
    `ALTER DATABASE "${database}" SET enable_seqscan = off`,
    `ALTER DATABASE "${database}" SET enable_sort = off`,
    `ALTER DATABASE "${database}" SET hnsw.ef_search = ${EF_SEARCH}`,
    'SET enable_seqscan = off',
    'SET enable_sort = off',
    `SET hnsw.ef_search = ${EF_SEARCH}`,
  ]) {
    await db.sequelize.query(statement);
  }
};

/** Every statement `run` executes, by the transaction it executed in. */
const captureSql = async (run: () => Promise<unknown>) => {
  const transactions = new Map<string, string[]>();
  const { logging } = db.sequelize.options;
  db.sequelize.options.logging = (line: string) => {
    const [, id, sql] = /^Executing \(([^)]*)\): ([\s\S]*)$/.exec(line) ?? [];
    if (id === undefined) return;
    transactions.set(id, [...(transactions.get(id) ?? []), sql]);
  };
  try {
    await run();
  } finally {
    db.sequelize.options.logging = logging;
  }
  return [...transactions.values()];
};

const isVectorOrdering = (sql: string) => {
  return /ORDER BY[^;]*<=>/.test(sql);
};

/**
 * The path of each vector ordering `run` executes, read from the plan Postgres
 * gives the same statement under the settings its transaction had made, and
 * the candidate list those settings leave.
 */
const pathsOf = async (run: () => Promise<unknown>) => {
  const captured = await captureSql(run);
  const paths: Array<{ path: Path; efSearch: string }> = [];
  for (const statements of captured.filter((all) => {
    return all.some(isVectorOrdering);
  })) {
    await db.sequelize.transaction(async (transaction) => {
      for (const sql of statements) {
        if (/set_config|SET LOCAL/.test(sql)) {
          await db.sequelize.query(sql, { transaction });
        }
        if (!isVectorOrdering(sql)) continue;
        const [plan] = await db.sequelize.query(
          `EXPLAIN ${sql.replace(/;\s*$/, '')}`,
          { transaction }
        );
        const [[setting]] = await db.sequelize.query(
          "SELECT current_setting('hnsw.ef_search') AS value",
          { transaction }
        );
        paths.push({
          path: JSON.stringify(plan).includes('_embedding_hnsw_idx')
            ? 'index'
            : 'exact',
          efSearch: (setting as { value: string }).value,
        });
      }
    });
  }
  return paths;
};

let adminToken: string;
let restrictedToken: string;
let projectId: string;
let crowdProjectId: string;

const asAdmin = () => {
  return authenticatedTestClient(adminToken);
};

const create = async (path: string, body: Record<string, unknown>) => {
  const res = await asAdmin().post(path).send(body);
  expect(res.status).toBe(201);
  return res.body.id as string;
};

const createStore = (args: { project: string; name: string }) => {
  return create('/api/v1/memory-stores', {
    project_id: args.project,
    name: args.name,
    tags: { env: 'public' },
  });
};

const createWorkflow = (project: string) => {
  return create('/api/v1/workflows', {
    project_id: project,
    name: 'board',
    states: [
      { name: 'open', initial: true },
      { name: 'done', terminal: true },
    ],
    transitions: [{ name: 'finish', from: ['open'], to: 'done' }],
  });
};

/**
 * Copies the row `where` names `CROWD_SIZE` times. SQL rather than requests
 * because a crowd wider than a candidate list is past a test's budget through
 * the API; `overrides` is a JSON object over `n`, the copy's number.
 */
const cloneRow = async (args: {
  table: string;
  where: string;
  overrides: string;
}) => {
  await db.sequelize.query(
    `INSERT INTO "${args.table}"
     SELECT (jsonb_populate_record(NULL::"${args.table}", to_jsonb(source) || ${args.overrides})).*
     FROM (SELECT * FROM "${args.table}" WHERE ${args.where} LIMIT 1) source,
          generate_series(1, ${CROWD_SIZE}) n`
  );
};

const CROWD_VECTOR = `'[1,' || (n * 0.0001)::text || repeat(',0', ${dim - 2}) || ']'`;

const crowd = async () => {
  crowdProjectId = await create('/api/v1/projects', { name: 'ANN crowd' });
  await asAdmin()
    .patch(`/api/v1/projects/${crowdProjectId}`)
    .send({ task_retrieval: 'embed' });

  await create('/api/v1/documents', {
    project_id: crowdProjectId,
    content: 'Crowd chunk.',
    path: '/ann/crowd.txt',
  });
  await cloneRow({
    table: 'document_chunks',
    where: `"content" = 'Crowd chunk.'`,
    overrides: `jsonb_build_object('id', 100000 + n, 'public_id', 'crowd_' || n, 'embedding', ${CROWD_VECTOR})`,
  });

  await create('/api/v1/memories', {
    memory_store_id: await createStore({
      project: crowdProjectId,
      name: 'ann-crowd',
    }),
    content: 'Crowd fact.',
  });
  await cloneRow({
    table: 'memory_contents',
    where: `"content" = 'Crowd fact.'`,
    overrides: `jsonb_build_object('id', 100000 + n, 'content_hash', 'crowd_' || n, 'normalized_hash', 'crowd_' || n, 'embedding', ${CROWD_VECTOR})`,
  });
  await cloneRow({
    table: 'memories',
    where: `"content_id" = (SELECT id FROM memory_contents WHERE "content" = 'Crowd fact.' ORDER BY id LIMIT 1)`,
    overrides: `jsonb_build_object('id', 100000 + n, 'public_id', 'crowd_' || n, 'content_id', 100000 + n)`,
  });

  await create('/api/v1/tasks', {
    project_id: crowdProjectId,
    workflow_id: await createWorkflow(crowdProjectId),
    title: 'Crowd task.',
  });
  await cloneRow({
    table: 'tasks',
    where: `"title" = 'Crowd task.'`,
    overrides: `jsonb_build_object('id', 100000 + n, 'public_id', 'crowd_' || n)`,
  });
  await cloneRow({
    table: 'task_embeddings',
    where: 'true',
    overrides: `jsonb_build_object('id', 100000 + n, 'task_id', 100000 + n, 'embedding', ${CROWD_VECTOR})`,
  });
};

const createRestrictedUser = async () => {
  const user = await create('/api/v1/users', {
    username: 'annrestricted',
    password: 'supersecret',
  });
  const policy = await create('/api/v1/policies', {
    document: {
      statement: [
        {
          effect: 'Allow',
          action: [
            'embeddings:CreateEmbeddings',
            'knowledge:SearchKnowledge',
            'tasks:GetTask',
          ],
          resource: ['*'],
        },
        {
          effect: 'Deny',
          action: ['knowledge:SearchKnowledge', 'tasks:GetTask'],
          resource: ['*'],
          condition: { StringEquals: { 'iam:ResourceTag/env': 'private' } },
        },
      ],
    },
  });
  await asAdmin()
    .put(`/api/v1/users/${user}/policies`)
    .send({ policy_ids: [policy] });
  return loginAs('annrestricted', 'supersecret');
};

type Source = 'document' | 'memory' | 'task';

const SOURCES: Source[] = ['document', 'memory', 'task'];

/** Fixture public ids by source, in distance order. */
const fixtures: Record<Source, string[]> = {
  document: [],
  memory: [],
  task: [],
};

type SearchResult = {
  document_id?: string;
  memory_id?: string;
  task_id?: string;
  similarity_score?: number;
};

const search = async (args: {
  source: Source;
  token?: string;
  body?: Record<string, unknown>;
}) => {
  const res = await authenticatedTestClient(args.token ?? adminToken)
    .post('/api/v1/knowledge/search')
    .send({
      project_id: projectId,
      query: QUERY,
      include_documents: args.source === 'document',
      include_memories: args.source === 'memory',
      include_tasks: args.source === 'task',
      ...args.body,
    });
  expect(res.status).toBe(200);
  return (res.body.results as SearchResult[]).map((result) => {
    return {
      id: result.document_id ?? result.memory_id ?? result.task_id,
      similarity: result.similarity_score,
    };
  });
};

const expected = (args: { source: Source; degrees: number[] }) => {
  return args.degrees.map((degrees) => {
    return {
      id: fixtures[args.source][DEGREES.indexOf(degrees)],
      similarity: expect.closeTo(cosine(degrees), 5),
    };
  });
};

beforeAll(async () => {
  // Before any request opens another pooled connection: the database default
  // only reaches a session established after it is set.
  await forceIndexLeaningPlanner();

  await testClient
    .post('/api/v1/users/bootstrap')
    .send({ username: 'annadmin', password: 'supersecret' });
  adminToken = await loginAs('annadmin', 'supersecret');

  await crowd();

  projectId = await create('/api/v1/projects', { name: 'ANN scoped' });
  await asAdmin()
    .patch(`/api/v1/projects/${projectId}`)
    .send({ task_retrieval: 'embed' });
  const storeId = await createStore({ project: projectId, name: 'ann-scoped' });
  const workflowId = await createWorkflow(projectId);

  for (const degrees of DEGREES) {
    const tags = tagsAt(degrees);
    const text = `${TOKEN} @${degrees}`;
    fixtures.document.push(
      await create('/api/v1/documents', {
        project_id: projectId,
        content: text,
        path: `/ann/${degrees}.txt`,
        tags,
      })
    );
    fixtures.memory.push(
      await create('/api/v1/memories', {
        memory_store_id: storeId,
        content: text,
        tags,
      })
    );
    fixtures.task.push(
      await create('/api/v1/tasks', {
        project_id: projectId,
        workflow_id: workflowId,
        title: text,
        tags,
      })
    );
  }

  restrictedToken = await createRestrictedUser();
});

afterEach(() => {
  delete process.env.KNOWLEDGE_EXACT_SEARCH_MAX_ROWS;
});

describe('POST /api/v1/knowledge/search — the path of a vector search', () => {
  describe.each(SOURCES)('over %s rows', (source) => {
    test('a selection at the threshold is measured exactly', async () => {
      usePath({ path: 'exact', rows: DEGREES.length });
      const paths = await pathsOf(() => {
        return search({ source });
      });
      expect(
        paths.map(({ path }) => {
          return path;
        })
      ).toEqual(['exact']);
    });

    test('a selection past the threshold is the planner’s, under its own settings', async () => {
      usePath({ path: 'index', rows: DEGREES.length });
      const paths = await pathsOf(() => {
        return search({ source, body: { limit: 3 } });
      });
      expect(paths).toEqual([{ path: 'index', efSearch: String(EF_SEARCH) }]);
    });

    test('a small selection is exact at the default threshold', async () => {
      const paths = await pathsOf(() => {
        return search({ source });
      });
      expect(
        paths.map(({ path }) => {
          return path;
        })
      ).toEqual(['exact']);
    });

    test('counting the selection reads no distance', async () => {
      const captured = await captureSql(() => {
        return search({ source });
      });
      const [statements] = captured.filter((all) => {
        return all.some(isVectorOrdering);
      });
      const count = statements.slice(0, statements.findIndex(isVectorOrdering));
      expect(count.join('\n')).toMatch(/LIMIT 1 OFFSET 4000/);
      expect(count.join('\n')).not.toContain('<=>');
    });

    describe.each<Path>(['exact', 'index'])('on the %s path', (path) => {
      test('answers the scope’s rows in distance order, with their cosine', async () => {
        usePath({ path, rows: DEGREES.length });
        expect(await search({ source, body: { limit: 3 } })).toEqual(
          expected({ source, degrees: DEGREES })
        );
      });

      test('fills the limit from the nearest rows of the scope', async () => {
        usePath({ path, rows: DEGREES.length });
        expect(await search({ source, body: { limit: 2 } })).toEqual(
          expected({ source, degrees: DEGREES.slice(0, 2) })
        );
      });

      test('a limit past the selection answers all of it', async () => {
        usePath({ path, rows: DEGREES.length });
        expect(await search({ source, body: { limit: 50 } })).toEqual(
          expected({ source, degrees: DEGREES })
        );
      });

      test('a row the caller’s policy excludes is never an answer', async () => {
        const allowed = DEGREES.filter((degrees) => {
          return degrees !== PRIVATE_DEGREES;
        });
        usePath({ path, rows: allowed.length });
        const paths = await pathsOf(async () => {
          expect(
            await search({ source, token: restrictedToken, body: { limit: 2 } })
          ).toEqual(expected({ source, degrees: allowed }));
        });
        expect(
          paths.map((each) => {
            return each.path;
          })
        ).toEqual([path]);
      });
    });
  });
});

describe('POST /api/v1/knowledge/search — the cosine of a full-text hit', () => {
  test.each(SOURCES)(
    'a %s only the full-text channel ranked reports it',
    async (source) => {
      const captured = await captureSql(async () => {
        const results = await search({
          source,
          // The floor drops every vector candidate, never a full-text one.
          body: { query: TOKEN, min_similarity: 0.99 },
        });
        expect(
          results.sort((a, b) => {
            return b.similarity! - a.similarity!;
          })
        ).toEqual(expected({ source, degrees: DEGREES }));
      });

      // A term in most of a corpus matches far more rows than are answered, so
      // the ranked statement reads no vector.
      const ranked = captured.flat().filter((sql) => {
        return sql.includes('websearch_to_tsquery');
      });
      expect(ranked).toHaveLength(1);
      expect(ranked[0]).not.toContain('<=>');
    }
  );
});

describe('POST /api/v1/memories — the search a write compares against', () => {
  // Missing the match does not fail loudly: the write falls through and
  // creates a near-duplicate.
  // A store past the threshold is measured whole too: the content row is an
  // outer join, whose rows no index can order.
  describe.each([
    ['at', 2],
    ['past', 1],
  ])('with the store %s the threshold', (_side, maxRows) => {
    let storeId: string;
    let nearestId: string;

    const write = (content: string) => {
      return asAdmin()
        .post('/api/v1/memories')
        .send({ memory_store_id: storeId, content });
    };

    beforeEach(async () => {
      storeId = await createStore({
        project: projectId,
        name: `ann-write-${maxRows}-${Math.random()}`,
      });
      nearestId = await create('/api/v1/memories', {
        memory_store_id: storeId,
        content: 'Prefers email @30',
      });
      await create('/api/v1/memories', {
        memory_store_id: storeId,
        content: 'Lives in Lisbon @60',
      });
      process.env.KNOWLEDGE_EXACT_SEARCH_MAX_ROWS = String(maxRows);
    });

    test('finds the store’s own near-duplicate', async () => {
      const paths = await pathsOf(async () => {
        const res = await write('Would rather be emailed @31');
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ action: 'skipped', id: nearestId });
      });
      expect(
        paths.map((each) => {
          return each.path;
        })
      ).toEqual(['exact']);
    });

    test('never matches a memory of another store', async () => {
      const res = await write('Sits on the crowd @0');
      expect(res.status).toBe(201);
      expect(res.body.action).toBe('created');
    });
  });
});
