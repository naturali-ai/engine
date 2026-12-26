import { db } from 'src/db';

import { installEmbeddingStub } from '../../embeddingStub';
import { copyDocument } from '../../fixtures/documentCopies';
import { authenticatedTestClient, loginAs, testClient } from '../../testClient';

/**
 * A search that scans every project's chunks answers the same as one that goes
 * to its own documents' chunks, so only the plan tells them apart: this
 * explains what a search runs, among enough chunks of another project for the
 * planner to choose as it does in a large table.
 */
const dim = Number(process.env.EMBEDDING_DIMENSIONS);
const TEXTS = ['first @10', 'second @30', 'third @70'];

const at = (degrees: number): number[] => {
  const vector = new Array<number>(dim).fill(0);
  vector[0] = Math.cos((degrees * Math.PI) / 180);
  vector[1] = Math.sin((degrees * Math.PI) / 180);
  return vector;
};

installEmbeddingStub({
  embed: (input) => {
    return at(Number(/@(\d+)/.exec(input)?.[1] ?? 0));
  },
});

describe('POST /api/v1/knowledge/search — the chunks a search reads', () => {
  let adminToken: string;
  let projectId: string;
  const documentIds: string[] = [];

  const create = async (path: string, body: object) => {
    const res = await authenticatedTestClient(adminToken)
      .post(`/api/v1${path}`)
      .send(body);
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const search = async (body: object) => {
    const res = await authenticatedTestClient(adminToken)
      .post('/api/v1/knowledge/search')
      .send({
        project_id: projectId,
        include_memories: false,
        include_tasks: false,
        ...body,
      });
    expect(res.status).toBe(200);
    return (res.body.results as Array<{ document_id: string }>).map(
      (result) => {
        return result.document_id;
      }
    );
  };

  /** The plan of each query over chunks that `during` runs. */
  const chunkPlansOf = async (during: () => Promise<unknown>) => {
    const executed: string[] = [];
    const { logging } = db.sequelize.options;
    db.sequelize.options.logging = (sql: string) => {
      executed.push(sql.replace(/^Executing \([^)]*\): /, ''));
    };
    try {
      await during();
    } finally {
      db.sequelize.options.logging = logging;
    }
    const plans: string[] = [];
    for (const sql of executed) {
      if (!sql.includes('FROM "document_chunks"')) continue;
      const [rows] = await db.sequelize.query(`EXPLAIN ${sql}`);
      plans.push(
        rows
          .map((row) => {
            return Object.values(row as Record<string, string>).join('');
          })
          .join('\n')
      );
    }
    return plans;
  };

  const expectOwnChunksOnly = (plans: string[]) => {
    for (const plan of plans) {
      expect(plan).toContain('document_chunks_document_id_idx');
      expect(plan).not.toContain('Seq Scan on document_chunks');
    }
  };

  beforeAll(async () => {
    await testClient
      .post('/api/v1/users/bootstrap')
      .send({ username: 'chunkplans', password: 'supersecret' });
    adminToken = await loginAs('chunkplans', 'supersecret');

    await create('/documents', {
      project_id: await create('/projects', { name: 'Chunk crowd' }),
      content: 'crowd @50',
      path: '/crowd.txt',
    });

    projectId = await create('/projects', { name: 'Chunk plans' });
    for (const [index, content] of TEXTS.entries()) {
      documentIds.push(
        await create('/documents', {
          project_id: projectId,
          content,
          path: `/own/${index}.txt`,
        })
      );
    }
    await copyDocument({ path: '/crowd.txt', copies: 3000 });
  }, 60_000);

  test('a search like a document reads its source, its count and its ranking by document', async () => {
    let found: string[] = [];
    const plans = await chunkPlansOf(async () => {
      found = await search({ similar_to_document_id: documentIds[0] });
    });
    expect(found).toEqual(documentIds.slice(1));
    expect(plans).toHaveLength(3);
    expectOwnChunksOnly(plans);
  });

  test('a search of a path with no query reads the chunks under it by document', async () => {
    let found: string[] = [];
    const plans = await chunkPlansOf(async () => {
      found = await search({ document_paths: ['/own/'] });
    });
    expect(found.sort()).toEqual([...documentIds].sort());
    expect(plans).toHaveLength(1);
    expectOwnChunksOnly(plans);
  });
});
