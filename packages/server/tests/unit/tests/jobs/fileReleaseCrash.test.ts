import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { Op } from '@ttoss/postgresdb';
import { db } from 'src/db';
import * as documentDeletion from 'src/lib/documentDeletion';
import {
  fieldsOf,
  fileReleaseQueue,
  listOf,
  RELEASE_BATCH,
} from 'src/lib/fileRelease';
import { enqueue } from 'src/lib/queue';
import { startQueueWorker, stopQueueWorker } from 'src/lib/queues';
import { saveTrace } from 'src/lib/traces';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { query } from '../../fixtures/channels/crashHarness';
import { startProcess } from '../../fixtures/channels/crashWorkerProcess';
import { pollUntil } from '../../fixtures/poll';
import { authenticatedTestClient } from '../../testClient';

/**
 * A process is killed with `SIGKILL` as a deletion commits, before what it
 * releases after the commit; another process releases it all.
 */

let token: string;
let projectId: string;

beforeAll(async () => {
  const project = await setupProjectWithUsers({
    prefix: 'relcrash',
    policyActions: [],
  });
  token = project.adminToken;
  projectId = project.projectId;
});

afterAll(async () => {
  await stopQueueWorker({ timeoutMs: 1000 });
});

const exited = (child: ChildProcess): Promise<NodeJS.Signals | null> => {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(child.signalCode);
  }
  return new Promise((resolve) => {
    child.removeAllListeners('exit').once('exit', (_code, signal) => {
      resolve(signal);
    });
  });
};

const killedDeleting = async (target: string): Promise<void> => {
  const child = await startProcess({
    script: path.join(__dirname, '../../fixtures/releaseCrashProcess.ts'),
    env: { RELEASE_CRASH_TARGET: target },
  });
  expect(await exited(child)).toBe('SIGKILL');
};

/** What another process finishes, its queued work made due. */
const finishedByAnother = async (read: () => Promise<number>) => {
  await query(`UPDATE queue_items SET available_at = 'epoch'`);
  startQueueWorker();
  try {
    await pollUntil({
      read,
      done: (left) => {
        return left === 0;
      },
    });
  } finally {
    await stopQueueWorker({ timeoutMs: 1000 });
  }
};

const storedBytes = (storagePaths: string[]): number => {
  return storagePaths.filter((storagePath) => {
    return fs.existsSync(storagePath);
  }).length;
};

test('killed deleting a conversation, its turn documents and their bytes go', async () => {
  const client = authenticatedTestClient(token);
  const created = await client
    .post('/api/v1/conversations')
    .send({ project_id: projectId });
  const conversationId = created.body.id as string;
  for (const message of ['first', 'second']) {
    const res = await client
      .post(`/api/v1/conversations/${conversationId}/messages`)
      .send({ message, role: 'user' });
    expect(res.status).toBe(201);
  }
  const conversation = await db.Conversation.findOne({
    where: { publicId: conversationId },
    rejectOnEmpty: true,
  });
  const files = await db.File.findAll({
    where: {
      path: { [Op.like]: `/.system/conversations/${conversationId}/%` },
    },
  });
  expect(files).toHaveLength(2);
  const storagePaths = files.map((file) => {
    return file.storagePath;
  });
  expect(storedBytes(storagePaths)).toBe(2);

  await killedDeleting(`conversation:${conversation.id}`);

  const documentsLeft = () => {
    return db.Document.count({
      where: {
        fileId: files.map((file) => {
          return file.id as number;
        }),
      },
    });
  };
  expect(
    await db.Conversation.count({ where: { id: conversation.id as number } })
  ).toBe(0);
  expect(await documentsLeft()).toBe(2);

  await finishedByAnother(async () => {
    return (await documentsLeft()) + storedBytes(storagePaths);
  });
});

test('killed deleting a document, its bytes go', async () => {
  const created = await authenticatedTestClient(token)
    .post('/api/v1/documents')
    .send({ project_id: projectId, content: 'bytes', filename: 'bytes.txt' });
  expect(created.status).toBe(201);
  const document = await db.Document.findOne({
    where: { publicId: created.body.id },
    include: [{ model: db.File, as: 'file', required: true }],
    rejectOnEmpty: true,
  });
  const storagePaths = [document.file.storagePath];
  expect(storedBytes(storagePaths)).toBe(1);

  await killedDeleting(`document:${document.publicId}`);

  expect(
    await db.Document.count({ where: { id: document.id as number } })
  ).toBe(0);
  expect(storedBytes(storagePaths)).toBe(1);

  await finishedByAnother(async () => {
    return storedBytes(storagePaths);
  });
});

test('killed purging a trace, its step objects go', async () => {
  const project = await db.Project.findOne({
    where: { publicId: projectId },
    rejectOnEmpty: true,
  });
  const provider = await db.AiProvider.create({
    projectId: project.id as number,
    name: 'Release crash provider',
    provider: 'openai',
    defaultModel: 'gpt-4o-mini',
    baseUrl: null,
    config: null,
    secretId: null,
  });
  const agent = await db.Agent.create({
    publicId: 'agt_relcrash_purge',
    projectId: project.id as number,
    aiProviderId: provider.id,
    name: 'Release crash agent',
  });
  const traceId = 'trc_relcrash_purge';
  const target = {
    traceId,
    projectId: project.id as number,
    projectPublicId: projectId,
    agentId: agent.publicId,
  };
  await saveTrace({ ...target, generationId: 'gen_relcrash_seed', steps: [] });
  const trace = await db.Trace.findOne({
    where: { publicId: traceId },
    rejectOnEmpty: true,
  });
  await db.Generation.create({
    publicId: 'gen_relcrash_purge',
    projectId: project.id as number,
    agentId: agent.id,
    traceId: trace.id,
    status: 'completed',
    startedAt: new Date(),
  });
  await saveTrace({
    ...target,
    generationId: 'gen_relcrash_purge',
    steps: [{ type: 'text-delta', text: 'secret' }],
  });
  const stepFiles = () => {
    return db.File.findAll({
      where: { path: { [Op.like]: `/.system/traces/${traceId}/%` } },
    });
  };
  const files = await stepFiles();
  expect(files).toHaveLength(1);
  const storagePaths = files.map((file) => {
    return file.storagePath;
  });
  expect(storedBytes(storagePaths)).toBe(1);

  await killedDeleting(`trace-purge:${traceId}`);

  await trace.reload();
  expect(trace.contentRedactedAt).not.toBeNull();
  expect(await stepFiles()).toHaveLength(1);

  await finishedByAnother(async () => {
    return (await stepFiles()).length + storedBytes(storagePaths);
  });
});

test('killed force-deleting a project, its stored objects are queued in bounded items and go', async () => {
  const project = await setupProjectWithUsers({
    prefix: 'relproj',
    policyActions: [],
  });
  const client = authenticatedTestClient(project.adminToken);
  const uploads = await Promise.all(
    Array.from({ length: RELEASE_BATCH + 1 }, (_, index) => {
      return client.post('/api/v1/files/upload/base64').send({
        project_id: project.projectId,
        filename: `object-${index}.txt`,
        content: Buffer.from(`object ${index}`).toString('base64'),
        content_type: 'text/plain',
      });
    })
  );
  const files = await db.File.findAll({
    where: {
      publicId: uploads.map((res) => {
        expect(res.status).toBe(201);
        return res.body.id as string;
      }),
    },
  });
  const storagePaths = files.map((file) => {
    return file.storagePath;
  });
  expect(storedBytes(storagePaths)).toBe(RELEASE_BATCH + 1);

  await killedDeleting(`project:${project.projectId}`);

  const items = await db.QueueItem.findAll({
    where: { queue: fileReleaseQueue.name },
  });
  const queued = items
    .map((item) => {
      return listOf(fieldsOf(fieldsOf(item.payload).args).objects).map(
        (object) => {
          return String(fieldsOf(object).storagePath);
        }
      );
    })
    .filter((paths) => {
      return paths.some((storagePath) => {
        return storagePaths.includes(storagePath);
      });
    });
  for (const paths of queued) {
    expect(paths.length).toBeLessThanOrEqual(RELEASE_BATCH);
  }
  expect(queued.flat().sort()).toEqual([...storagePaths].sort());

  await finishedByAnother(async () => {
    return storedBytes(storagePaths);
  });
});

test('a release that fails at once is run by the worker', async () => {
  const client = authenticatedTestClient(token);
  const created = await client
    .post('/api/v1/conversations')
    .send({ project_id: projectId });
  const conversationId = created.body.id as string;
  const added = await client
    .post(`/api/v1/conversations/${conversationId}/messages`)
    .send({ message: 'gone', role: 'user' });
  const document = await db.Document.findOne({
    where: { publicId: added.body.document_id },
    include: [{ model: db.File, as: 'file', required: true }],
    rejectOnEmpty: true,
  });
  const storagePaths = [document.file.storagePath];
  // Drives the release's catch: the item stays for the worker.
  const fail = jest
    .spyOn(documentDeletion, 'releaseTurnDocument')
    .mockRejectedValueOnce(new Error('the storage is unreachable'));
  try {
    const res = await client.delete(
      `/api/v1/conversations/${conversationId}/messages/${document.publicId}`
    );
    expect(res.status).toBe(204);
  } finally {
    fail.mockRestore();
  }
  const documentLeft = () => {
    return db.Document.count({ where: { id: document.id as number } });
  };
  expect(await documentLeft()).toBe(1);

  await finishedByAnother(async () => {
    return (await documentLeft()) + storedBytes(storagePaths);
  });
});

test('an item of a release nothing declares fails and stays', async () => {
  await enqueue({
    queue: fileReleaseQueue,
    payload: { kind: 'undeclared', args: {} },
    group: 'undeclared',
  });
  startQueueWorker();
  try {
    const [item] = await pollUntil({
      read: () => {
        return db.QueueItem.findAll({ where: { groupKey: 'undeclared' } });
      },
      done: (items) => {
        return items.length === 1 && items[0].failures > 0;
      },
    });
    expect(item.error?.code).toBe('INTERNAL_ERROR');
    expect(item.failedAt).toBeNull();
  } finally {
    await stopQueueWorker({ timeoutMs: 1000 });
  }
});
