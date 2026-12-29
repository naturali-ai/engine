import { Op } from '@ttoss/postgresdb';
import { db } from 'src/db';
import { RELEASE_BATCH } from 'src/lib/fileRelease';
import { saveTrace } from 'src/lib/traces';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import {
  finishedByAnother,
  killedDeleting,
  queuedLists,
  storedBytes,
} from '../../fixtures/releaseCrash';
import { authenticatedTestClient } from '../../testClient';

/**
 * An owner holding more than one batch of system files is released through
 * items of at most `RELEASE_BATCH` each, by another process once the deleting
 * one is killed as its delete commits.
 */

let token: string;
let projectId: string;

beforeAll(async () => {
  const project = await setupProjectWithUsers({
    prefix: 'relbatch',
    policyActions: [],
  });
  token = project.adminToken;
  projectId = project.projectId;
});

const expectBounded = (lists: unknown[][]): void => {
  for (const list of lists) {
    expect(list.length).toBeLessThanOrEqual(RELEASE_BATCH);
  }
};

test('a conversation with more than one batch of turn documents is released in bounded items', async () => {
  const client = authenticatedTestClient(token);
  const created = await client
    .post('/api/v1/conversations')
    .send({ project_id: projectId });
  const conversationId = created.body.id as string;
  for (let index = 0; index <= RELEASE_BATCH; index += 1) {
    const res = await client
      .post(`/api/v1/conversations/${conversationId}/messages`)
      .send({ message: `message ${index}`, role: 'user' });
    expect(res.status).toBe(201);
  }
  const conversation = await db.Conversation.findOne({
    where: { publicId: conversationId },
    rejectOnEmpty: true,
  });
  const documents = await db.Document.findAll({
    include: [
      {
        model: db.File,
        as: 'file',
        required: true,
        where: {
          path: { [Op.like]: `/.system/conversations/${conversationId}/%` },
        },
      },
    ],
  });
  expect(documents).toHaveLength(RELEASE_BATCH + 1);
  const documentIds = documents.map((document) => {
    return document.id as number;
  });
  const storagePaths = documents.map((document) => {
    return document.file.storagePath;
  });

  await killedDeleting(`conversation:${conversation.id}`);

  const queued = await queuedLists({
    kind: 'system_files.conversations',
    field: 'documentIds',
  });
  expectBounded(queued);
  expect(queued.flat().map(Number).sort()).toEqual([...documentIds].sort());

  await finishedByAnother(async () => {
    const documentsLeft = await db.Document.count({
      where: { id: documentIds },
    });
    return documentsLeft + storedBytes(storagePaths);
  });
});

test('an agent with more than one batch of traces is released in bounded items', async () => {
  const project = await db.Project.findOne({
    where: { publicId: projectId },
    rejectOnEmpty: true,
  });
  const provider = await db.AiProvider.create({
    projectId: project.id as number,
    name: 'Release batch provider',
    provider: 'openai',
    defaultModel: 'gpt-4o-mini',
    baseUrl: null,
    config: null,
    secretId: null,
  });
  const agent = await db.Agent.create({
    publicId: 'agt_relbatch',
    projectId: project.id as number,
    aiProviderId: provider.id,
    name: 'Release batch agent',
  });
  const traceIds = Array.from({ length: RELEASE_BATCH + 1 }, (_, index) => {
    return `trc_relbatch_${index}`;
  });
  for (const traceId of traceIds) {
    const target = {
      traceId,
      projectId: project.id as number,
      projectPublicId: projectId,
      agentId: agent.publicId,
      generationId: `gen_${traceId}`,
    };
    await saveTrace({ ...target, steps: [] });
    const trace = await db.Trace.findOne({
      where: { publicId: traceId },
      rejectOnEmpty: true,
    });
    await db.Generation.create({
      publicId: target.generationId,
      projectId: target.projectId,
      agentId: agent.id,
      traceId: trace.id,
      status: 'completed',
      startedAt: new Date(),
    });
    await saveTrace({
      ...target,
      steps: [{ type: 'text-delta', text: 'step' }],
    });
  }
  const stepFiles = () => {
    return db.File.findAll({
      where: { path: { [Op.like]: '/.system/traces/trc_relbatch_%' } },
    });
  };
  const storagePaths = (await stepFiles()).map((file) => {
    return file.storagePath;
  });
  expect(storagePaths).toHaveLength(RELEASE_BATCH + 1);

  await killedDeleting(`agent:${agent.publicId}`);

  const queued = await queuedLists({
    kind: 'system_files.traces',
    field: 'traces',
  });
  expectBounded(queued);
  expect(
    queued
      .flat()
      .map((trace) => {
        return String(Object(trace).publicId);
      })
      .sort()
  ).toEqual([...traceIds].sort());

  await finishedByAnother(async () => {
    return (await stepFiles()).length + storedBytes(storagePaths);
  });
});
