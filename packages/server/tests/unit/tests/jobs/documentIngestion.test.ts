import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { db } from 'src/db';
import { ingestionQueue } from 'src/lib/documentIngestionQueue';
import { drainIngestionOnce } from 'src/lib/documentIngestionWorker';

import { testGrant } from '../../fixtures/bootstrap';
import { pollFor, pollUntil } from '../../fixtures/poll';
import { secretSentinel } from '../../fixtures/secretSentinel';
import { authenticatedTestClient, loginAs, testClient } from '../../testClient';

/** Past any lease: a worker claiming then finds the holder dead. */
const AFTER_LEASE_MS = 10 * 60 * 1000;

const later = (ms: number) => {
  return new Date(Date.now() + ms);
};

const gate = () => {
  let open = (): void => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
};

const listen = async (server: Server): Promise<string> => {
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

type ConverterCall = {
  filename: string;
  token: string;
  layer: unknown;
};

const CREDENTIAL = secretSentinel({ label: 'ingest' });

/**
 * The queued ingest, its worker driven by hand: `drainIngestionOnce` at a later
 * clock is another worker finding the first one dead. The converter and the
 * embedding provider are local servers, so every billed call is counted.
 */
/** The queue's items still to run; the table holds the platform's events too. */
const queuedIngests = () => {
  return db.QueueItem.count({
    where: { queue: ingestionQueue.name, failedAt: null },
  });
};

describe('document ingestion queue', () => {
  let adminToken: string;
  let projectId: string;
  let converter: Server;
  let embeddings: Server;
  let files = 0;
  const env = { ...process.env };
  const converted: ConverterCall[] = [];
  const embedded: string[] = [];
  let convert: (filename: string) => Promise<object>;
  let beforeEmbedding: (text: string) => Promise<void>;

  const asAdmin = () => {
    return authenticatedTestClient(adminToken);
  };

  const ingest = async (args: {
    contentType: string;
    content?: string;
    /** Who ingests; the admin when omitted. */
    token?: string;
  }) => {
    files += 1;
    const filename = `file-${files}.${args.contentType === 'audio/ogg' ? 'ogg' : 'txt'}`;
    const upload = await asAdmin()
      .post('/api/v1/files/upload')
      .attach('file', Buffer.from(args.content ?? filename), {
        filename,
        contentType: args.contentType,
      })
      .field('project_id', projectId);
    expect(upload.status).toBe(201);
    const res = await authenticatedTestClient(args.token ?? adminToken)
      .post('/api/v1/documents/ingest')
      .send({ project_id: projectId, file_id: upload.body.id });
    expect(res.status).toBe(202);
    expect(res.body.status).toBe('pending');
    return { id: res.body.id as string, filename };
  };

  const statusOf = async (id: string) => {
    const res = await asAdmin().get(`/api/v1/documents/${id}/status`);
    expect(res.status).toBe(200);
    return res.body;
  };

  const rowOf = async (id: string) => {
    const row = await db.Document.findOne({ where: { publicId: id } });
    return row!;
  };

  const chunksOf = async (id: string) => {
    const chunks = await db.DocumentChunk.findAll({
      where: { documentId: (await rowOf(id)).id },
      order: [['chunkIndex', 'ASC']],
    });
    return chunks.map((chunk) => {
      return chunk.content;
    });
  };

  const itemsOf = async (id: string) => {
    return db.QueueItem.findAll({
      where: { thread: String((await rowOf(id)).id), failedAt: null },
      order: [['id', 'ASC']],
    });
  };

  const callsFor = (filename: string) => {
    return converted.filter((call) => {
      return call.filename === filename;
    });
  };

  const callBack = (args: { id: string; token: string; body: object }) => {
    return testClient
      .post(
        `/api/v1/documents/${args.id}/ingestion-callback?token=${args.token}`
      )
      .send(args.body);
  };

  const deferred = async () => {
    convert = async () => {
      return { status: 'pending' };
    };
    const doc = await ingest({ contentType: 'audio/ogg' });
    expect(await drainIngestionOnce()).toBe(1);
    return { ...doc, token: callsFor(doc.filename)[0].token };
  };

  beforeAll(async () => {
    process.env.INGESTION_WORKER_DISABLED = 'true';
    process.env.NATURALI_ENGINE_BASE_URL = 'https://engine.example.test';

    converter = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => {
        raw += String(chunk);
      });
      req.on('end', () => {
        const body = JSON.parse(raw);
        const { filename } = body.file;
        converted.push({
          filename,
          token: body.callback.token,
          layer: req.headers['x-naturali-engine-context-layer'],
        });
        void convert(filename).then((answer) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(answer));
        });
      });
    });
    embeddings = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => {
        raw += String(chunk);
      });
      req.on('end', () => {
        const { input, model } = JSON.parse(raw);
        const text = [input].flat()[0];
        embedded.push(text);
        void beforeEmbedding(text).then(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              object: 'list',
              model,
              data: [
                {
                  object: 'embedding',
                  index: 0,
                  embedding: Array(1024).fill(0.1),
                },
              ],
              usage: { prompt_tokens: 1, total_tokens: 1 },
            })
          );
        });
      });
    });
    const converterUrl = await listen(converter);
    process.env.EMBEDDING_BASE_URL = `${await listen(embeddings)}/v1`;

    await testClient
      .post('/api/v1/users/bootstrap')
      .send({ username: 'ingestqueue', password: 'supersecret' });
    adminToken = await loginAs('ingestqueue', 'supersecret');
    const project = await asAdmin()
      .post('/api/v1/projects')
      .send({ name: 'Ingestion queue' });
    projectId = project.body.id;
    const tool = await asAdmin()
      .post('/api/v1/tools')
      .send({
        project_id: projectId,
        name: 'converter',
        type: 'http',
        execute: { url: converterUrl, method: 'POST' },
      });
    const rule = await asAdmin()
      .post('/api/v1/ingestion-rules')
      .send({
        policy_ids: await testGrant({ token: adminToken }),
        project_id: projectId,
        content_type_glob: 'audio/ogg',
        tool_id: tool.body.id,
        chunk_strategy: 'page',
      });
    expect(rule.status).toBe(201);
  });

  beforeEach(async () => {
    await db.QueueItem.destroy({ where: {}, truncate: true });
    beforeEmbedding = async () => {};
    convert = async (filename) => {
      return {
        pages: [{ text: `${filename} one` }, { text: `${filename} two` }],
      };
    };
  });

  afterAll(async () => {
    process.env = env;
    for (const server of [converter, embeddings]) {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  });

  test('an accepted ingest is one item, in its document thread', async () => {
    const { id } = await ingest({ contentType: 'text/plain', content: 'Hi.' });
    const [item, ...rest] = await itemsOf(id);
    expect(rest).toEqual([]);
    expect(item.queue).toBe('document_ingestion');

    expect(await drainIngestionOnce()).toBe(1);
    expect(await statusOf(id)).toMatchObject({ status: 'ready' });
    expect(await itemsOf(id)).toEqual([]);
  });

  describe("an IAM token's tool_context layer", () => {
    /** A token whose every tool call carries the credential. */
    const tokenWithLayer = async () => {
      const key = await asAdmin()
        .post('/api/v1/api-keys')
        .send({ name: 'mint', project_id: projectId });
      const minted = await authenticatedTestClient(key.body.key)
        .post('/api/v1/iam/tokens')
        .send({
          policy: { statement: [{ effect: 'Allow', action: ['*'] }] },
          tool_context: { layer: CREDENTIAL },
        });
      expect(minted.status).toBe(201);
      return minted.body.token as string;
    };

    const stored = async () => {
      return db.QueueItem.findAll({ where: { queue: 'document_ingestion' } });
    };

    test('waits encrypted and reaches the converter', async () => {
      const { filename } = await ingest({
        contentType: 'audio/ogg',
        token: await tokenWithLayer(),
      });
      expect(await stored()).toHaveLength(1);
      expect(JSON.stringify(await stored())).not.toContain(CREDENTIAL);
      await drainIngestionOnce();
      expect(callsFor(filename)[0].layer).toBe(CREDENTIAL);
      expect(await stored()).toEqual([]);
    });

    test('leaves the item once the converter answers later', async () => {
      convert = async () => {
        return { status: 'pending' };
      };
      const { id, filename } = await ingest({
        contentType: 'audio/ogg',
        token: await tokenWithLayer(),
      });
      await drainIngestionOnce();
      const [{ payload }] = await stored();
      expect(Object.keys(payload)).toEqual(['attemptId']);

      const called = await callBack({
        id,
        token: callsFor(filename)[0].token,
        body: { pages: [{ text: 'heard' }] },
      });
      expect(called.status).toBe(204);
      await drainIngestionOnce();
      expect(await chunksOf(id)).toEqual(['heard']);
    });

    test('is not kept by an item that failed', async () => {
      const { id } = await ingest({
        contentType: 'audio/ogg',
        token: await tokenWithLayer(),
      });
      const [item] = await stored();
      await item.update({ failures: 5, error: { code: 'X', message: 'x' } });
      await drainIngestionOnce();
      const [failed] = await stored();
      expect(failed.failedAt).not.toBeNull();
      expect(Object.keys(failed.payload)).toEqual(['attemptId']);
      expect((await statusOf(id)).status).toBe('failed');
    });
  });

  test('a document waiting in the queue is not failed by a read past the stall window', async () => {
    const { id } = await ingest({ contentType: 'text/plain', content: 'Hi.' });
    await db.Document.update(
      { status: 'pending', updatedAt: later(-60 * 60 * 1000) },
      { where: { publicId: id }, silent: true }
    );
    expect((await statusOf(id)).status).toBe('pending');
  });

  test('a worker killed during the conversion leaves it to the next one', async () => {
    const dead = gate();
    convert = async () => {
      await dead.opened;
      return { pages: [{ text: 'too late' }] };
    };
    const { id, filename } = await ingest({ contentType: 'audio/ogg' });
    const dying = drainIngestionOnce();
    await pollUntil({
      read: () => {
        return callsFor(filename).length;
      },
      done: (calls) => {
        return calls === 1;
      },
    });
    convert = async () => {
      return { pages: [{ text: 'in time' }] };
    };
    expect(await drainIngestionOnce({ now: later(AFTER_LEASE_MS) })).toBe(1);
    dead.open();
    await dying;

    expect((await statusOf(id)).status).toBe('ready');
    expect(await chunksOf(id)).toEqual(['in time']);
  });

  test('a worker killed while embedding is not converted or embedded again', async () => {
    const dead = gate();
    beforeEmbedding = async (text) => {
      if (text.endsWith('two')) await dead.opened;
    };
    const { id, filename } = await ingest({ contentType: 'audio/ogg' });
    const dying = drainIngestionOnce();
    await pollUntil({
      read: () => {
        return chunksOf(id);
      },
      done: (chunks) => {
        return chunks.length === 1;
      },
    });
    beforeEmbedding = async () => {};
    expect(await drainIngestionOnce({ now: later(AFTER_LEASE_MS) })).toBe(1);
    expect(await statusOf(id)).toMatchObject({ status: 'ready' });
    dead.open();
    await dying;

    expect(callsFor(filename)).toHaveLength(1);
    expect(
      embedded.filter((text) => {
        return text === `${filename} one`;
      })
    ).toHaveLength(1);
    expect(await chunksOf(id)).toEqual([`${filename} one`, `${filename} two`]);
    expect((await rowOf(id)).status).toBe('ready');
  });

  test('two workers on one interrupted ingest leave one set of chunks', async () => {
    const both = gate();
    beforeEmbedding = async () => {
      await both.opened;
    };
    const { id, filename } = await ingest({ contentType: 'audio/ogg' });
    const embeddedNow = () => {
      return embedded.filter((text) => {
        return text.startsWith(`${filename} `);
      }).length;
    };
    const first = drainIngestionOnce();
    await pollUntil({
      read: embeddedNow,
      done: (count) => {
        return count === 2;
      },
    });
    const second = drainIngestionOnce({ now: later(AFTER_LEASE_MS) });
    await pollUntil({
      read: embeddedNow,
      done: (count) => {
        return count === 4;
      },
    });
    both.open();
    await Promise.all([first, second]);
    expect(await chunksOf(id)).toEqual([`${filename} one`, `${filename} two`]);
    expect((await statusOf(id)).status).toBe('ready');
  });

  test('an ingest interrupted at every attempt ends as failed', async () => {
    const hung = gate();
    convert = async () => {
      await hung.opened;
      return { pages: [] };
    };
    const { id } = await ingest({ contentType: 'audio/ogg' });
    const drains: Array<Promise<number>> = [];
    await pollFor({
      read: async () => {
        const now = later((drains.length + 1) * AFTER_LEASE_MS);
        const attempts = (await itemsOf(id))[0]?.attempts ?? 0;
        if (attempts === drains.length)
          drains.push(drainIngestionOnce({ now }));
        return rowOf(id);
      },
      pick: (row) => {
        return row.status === 'failed' ? row : undefined;
      },
    });
    expect((await statusOf(id)).error.code).toBe('INGESTION_FAILED');
    hung.open();
    await Promise.all(drains);
    expect((await statusOf(id)).error.code).toBe('INGESTION_FAILED');
  });

  test('a re-ingest supersedes the one running, which stops and writes nothing more', async () => {
    const slow = gate();
    convert = async () => {
      await slow.opened;
      return { pages: [{ text: 'superseded' }] };
    };
    const { id, filename } = await ingest({ contentType: 'audio/ogg' });
    const running = drainIngestionOnce();
    await pollUntil({
      read: () => {
        return callsFor(filename).length;
      },
      done: (calls) => {
        return calls === 1;
      },
    });
    const again = await asAdmin()
      .post(`/api/v1/documents/${id}/ingest`)
      .send({});
    expect(again.status).toBe(202);
    expect(again.body).toMatchObject({ status: 'pending', chunk_count: 0 });
    expect(await drainIngestionOnce()).toBe(0);

    convert = async () => {
      return { pages: [{ text: 'current' }] };
    };
    slow.open();
    await running;
    expect(await chunksOf(id)).toEqual([]);
    expect(await drainIngestionOnce()).toBe(1);
    expect(await chunksOf(id)).toEqual(['current']);
    expect((await statusOf(id)).status).toBe('ready');
  });

  describe('a converter that defers', () => {
    test('holds the item to its deadline, then the document fails with no read', async () => {
      const { id, filename } = await deferred();
      const [item] = await itemsOf(id);
      expect(item.claimedAt).toBeNull();
      expect(item.availableAt.getTime()).toBeGreaterThan(
        later(25 * 60 * 1000).getTime()
      );
      expect(await drainIngestionOnce()).toBe(0);

      await db.Document.update(
        { status: 'processing', updatedAt: later(-31 * 60 * 1000) },
        { where: { publicId: id }, silent: true }
      );
      expect(await drainIngestionOnce({ now: later(31 * 60 * 1000) })).toBe(1);
      expect(await rowOf(id)).toMatchObject({
        status: 'failed',
        error: { code: 'CONVERSION_TIMEOUT' },
      });
      expect(await itemsOf(id)).toEqual([]);
      expect(callsFor(filename)).toHaveLength(1);
    });

    test('an item found before the deadline waits again, calling nothing', async () => {
      const { id, filename } = await deferred();
      expect(await drainIngestionOnce({ now: later(31 * 60 * 1000) })).toBe(1);
      expect((await rowOf(id)).status).toBe('processing');
      expect(await itemsOf(id)).toHaveLength(1);
      expect(callsFor(filename)).toHaveLength(1);
    });

    test('its callback is stored, and wakes the item that indexes it', async () => {
      const { id, filename, token } = await deferred();
      const res = await callBack({ id, token, body: { text: 'Delivered.' } });
      expect(res.status).toBe(204);
      expect((await rowOf(id)).status).toBe('processing');
      const replay = await callBack({ id, token, body: { text: 'Again.' } });
      expect(replay.status).toBe(409);

      expect(await drainIngestionOnce()).toBe(1);
      expect((await statusOf(id)).status).toBe('ready');
      expect(await chunksOf(id)).toEqual(['Delivered.']);
      expect(callsFor(filename)).toHaveLength(1);
      expect(await itemsOf(id)).toEqual([]);
    });

    test('a callback landing before the item is parked is not left to the deadline', async () => {
      const answered = gate();
      convert = async () => {
        await answered.opened;
        return { status: 'pending' };
      };
      const { id, filename } = await ingest({ contentType: 'audio/ogg' });
      const draining = drainIngestionOnce();
      await pollUntil({
        read: () => {
          return callsFor(filename).length;
        },
        done: (calls) => {
          return calls === 1;
        },
      });
      await db.sequelize.transaction(async (transaction) => {
        // Holds back the parking, which writes the item, and nothing else.
        await db.QueueItem.findAll({
          where: { queue: ingestionQueue.name },
          lock: true,
          transaction,
        });
        answered.open();
        await pollUntil({
          read: () => {
            return rowOf(id);
          },
          done: (row) => {
            return row.conversionAttemptId !== null;
          },
        });
        const { token } = callsFor(filename)[0];
        const res = await callBack({ id, token, body: { text: 'Early.' } });
        expect(res.status).toBe(204);
      });
      await draining;
      expect(await drainIngestionOnce()).toBe(1);
      expect(await chunksOf(id)).toEqual(['Early.']);
    });

    test('a callback finishes a document whose ingest has no item', async () => {
      const { id, token } = await deferred();
      await db.QueueItem.destroy({ where: {}, truncate: true });
      await db.Document.update(
        { ingestionAttemptId: null },
        { where: { publicId: id } }
      );
      const res = await callBack({ id, token, body: { text: 'Delivered.' } });
      expect(res.status).toBe(204);
      expect(await drainIngestionOnce()).toBe(1);
      expect(await chunksOf(id)).toEqual(['Delivered.']);
    });

    test('unrecognized output fails the document', async () => {
      const { id, token } = await deferred();
      const res = await callBack({ id, token, body: { status: 'pending' } });
      expect(res.status).toBe(422);
      expect(await rowOf(id)).toMatchObject({
        status: 'failed',
        error: { code: 'CONVERTER_OUTPUT_INVALID' },
      });
    });

    test('a re-ingest does not wait for the deadline of the one it replaces', async () => {
      const { id } = await deferred();
      convert = async () => {
        return { pages: [{ text: 'converted at once' }] };
      };
      await asAdmin().post(`/api/v1/documents/${id}/ingest`).send({});
      expect(await drainIngestionOnce()).toBe(1);
      expect(await drainIngestionOnce()).toBe(1);
      expect(await chunksOf(id)).toEqual(['converted at once']);
    });
  });

  test('a document deleted while its ingest waits leaves nothing to run', async () => {
    const { id } = await ingest({ contentType: 'text/plain', content: 'Hi.' });
    expect((await asAdmin().delete(`/api/v1/documents/${id}`)).status).toBe(
      204
    );
    expect(await drainIngestionOnce()).toBe(1);
    expect(await queuedIngests()).toBe(0);
  });

  test('an item with an unreadable payload fails, and changes no document', async () => {
    const { id } = await ingest({ contentType: 'text/plain', content: 'Hi.' });
    await db.QueueItem.update({ payload: {}, failures: 3 }, { where: {} });
    expect(await drainIngestionOnce()).toBe(1);
    expect(await queuedIngests()).toBe(1);
    expect(await drainIngestionOnce()).toBe(0);
    expect(await drainIngestionOnce({ now: later(60_000) })).toBe(1);
    expect(await queuedIngests()).toBe(0);
    expect((await rowOf(id)).status).toBe('pending');
  });
});
