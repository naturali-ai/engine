import { db } from 'src/db';
import { uniteActors } from 'src/lib/actorUnion';
import { drainPlaybookQueues } from 'src/lib/playbookWorker';
import { drainQueue } from 'src/lib/queue';
import { sessionTurns } from 'src/lib/sessionTurnQueue';

import {
  holdingsOf,
  settleUnions,
  startUnionProject,
  type UnionProject,
} from '../../fixtures/actorUnions';
import { approveDecision } from '../../fixtures/approvalDecisions';
import { proposeCalls } from '../../fixtures/scriptedModel';

/**
 * Work that waited as its actor was joined into another: a turn queued, a
 * call held for a person, and a case's node. Each goes on for the actor that
 * stays, in the identity it hands its tools and in what it writes.
 */

let project: UnionProject;

beforeAll(async () => {
  process.env.ACTOR_UNION_WORKER_DISABLED = 'true';
  process.env.SESSION_TURN_WORKER_DISABLED = 'true';
  project = await startUnionProject({ prefix: 'unionqueued' });
});

afterAll(async () => {
  delete process.env.ACTOR_UNION_WORKER_DISABLED;
  delete process.env.SESSION_TURN_WORKER_DISABLED;
  await project.close();
});

/** A tool told whom it serves, bound to an agent that may write memories. */
const servingAgent = async (tool: Record<string, unknown> = {}) => {
  const name = project.unique('serve');
  const { id } = await project.createTool({
    name,
    execute: {
      url: `${project.target.baseUrl}/${name}`,
      method: 'POST',
      headers: { 'x-serves': '{{context:actor_id}}' },
    },
    ...tool,
  });
  const agentId = await project.createAgent({
    tool_bindings: [{ tool_id: id }],
    knowledge_config: {
      memory_store_ids: [project.storeId],
      write_memory_store_id: project.storeId,
    },
  });
  return {
    agentId,
    calls: proposeCalls([
      { name, args: { amount: 1 } },
      { name: 'write_memory', args: { content: project.unique('learned') } },
    ]).content,
    served: () => {
      return project.target.requestsAt(`/${name}`).map(({ headers }) => {
        return headers['x-serves'];
      });
    },
  };
};

const memoriesOf = async (id: string) => {
  return (await holdingsOf(id))['Memory.actorId'];
};

test('a turn waiting its delay runs for the actor that stays', async () => {
  const [from, into] = [await project.actor(), await project.actor()];
  const { agentId, calls, served } = await servingAgent();
  const session = await project.created('/api/v1/sessions', {
    agent_id: agentId,
    actor_id: from,
    auto_generate: true,
    message_delay_seconds: 60,
  });
  await project.created(`/api/v1/sessions/${session.id}/messages`, {
    message: calls,
  });

  await uniteActors({ from, into, shape: 'accounts' });
  expect(
    await drainQueue({
      queue: sessionTurns,
      now: new Date(Date.now() + 120_000),
    })
  ).toBe(1);

  expect(served()).toEqual([into]);
  expect(await memoriesOf(into)).toBe(1);
  expect(await memoriesOf(from)).toBe(undefined);
});

test('a call held for a person stays pending, and approved runs for the actor that stays', async () => {
  const [from, into] = [await project.actor(), await project.actor()];
  const guardrailId = await project.createGuardrail({
    class: 'require_decision',
  });
  // Its agent writes to a store tagged with the actor it serves, and no other.
  const store = await project.created('/api/v1/memory-stores', {
    project_id: project.projectId,
    name: project.unique('store'),
    tags: { owner: into },
  });
  const policyId = await project.createPolicy({
    statement: [
      {
        effect: 'Allow',
        action: ['memories:*'],
        condition: {
          StringEquals: { 'iam:ResourceTag/owner': '${iam:ActorId}' },
        },
      },
    ],
  });
  const agentId = await project.createAgent({
    guardrail_ids: [guardrailId],
    policy_ids: [policyId],
    knowledge_config: { write_memory_store_id: store.id },
  });
  const content = project.unique('learned');
  const sessionId = await project.session(
    from,
    proposeCalls([{ name: 'write_memory', args: { content } }]).content,
    agentId
  );
  await project
    .api()
    .post(`/api/v1/sessions/${sessionId}/generate?wait=true`)
    .send({});
  const pending = async () => {
    const res = await project
      .api()
      .get(
        `/api/v1/decisions?project_id=${project.projectId}&status=pending&limit=100`
      );
    return (res.body.data as { id: string }[]).map(({ id }) => {
      return id;
    });
  };
  const [decisionId] = await pending();

  await uniteActors({ from, into, shape: 'accounts' });
  await settleUnions();
  expect(await pending()).toEqual([decisionId]);

  const res = await approveDecision({
    token: project.adminToken,
    id: decisionId,
  });
  expect(res.status).toBe(200);
  while ((await drainQueue({ queue: sessionTurns })) > 0);

  expect(await memoriesOf(into)).toBe(1);
  expect(await memoriesOf(from)).toBe(undefined);
});

test('a case’s node queued before the union runs for the actor that stays', async () => {
  const [from, into] = [await project.actor(), await project.actor()];
  const { agentId, calls, served } = await servingAgent();
  const playbookId = await project.playbook({
    nodes: [
      {
        id: 'ask',
        title: 'Ask',
        kind: 'execute',
        final: true,
        inputs: [
          {
            name: 'prompt',
            schema: { type: 'string' },
            required: true,
            source: 'manual',
          },
        ],
        executor: { type: 'agent', id: agentId },
      },
    ],
  });
  const caseId = await project.openCase({ playbookId, actorId: from });
  process.env.PLAYBOOK_WORKER_DISABLED = 'true';
  const written = await project
    .api()
    .post(`/api/v1/playbook-cases/${caseId}/inputs`)
    .send({
      inputs: [
        {
          node_id: 'ask',
          name: 'prompt',
          value: calls,
          expected_revision: null,
        },
      ],
    });
  expect(written.status).toBe(200);
  expect(
    await db.PlaybookExecution.count({ where: { status: 'queued' } })
  ).toBe(1);

  await uniteActors({ from, into, shape: 'chat' });
  delete process.env.PLAYBOOK_WORKER_DISABLED;
  await drainPlaybookQueues();

  expect(served()).toEqual([into]);
  expect(await memoriesOf(into)).toBe(1);
  expect(await memoriesOf(from)).toBe(undefined);
});
