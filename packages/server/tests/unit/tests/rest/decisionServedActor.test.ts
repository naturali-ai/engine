import crypto from 'node:crypto';

import { db } from 'src/db';
import { actorTokenAudience } from 'src/lib/actorIssuer';
import { flushPlaybookExecutions } from 'src/lib/playbookWorker';

import { approvalAnswer, openApproval } from '../../fixtures/approvalDecisions';
import { setupProjectWithUsers, testGrant } from '../../fixtures/bootstrap';
import { createPlaybookCase } from '../../fixtures/playbookCase';
import { authenticatedTestClient, testClient } from '../../testClient';

/** Revenue is collected, then approved by a person: the case's decision. */
const DEFINITION = {
  nodes: [
    {
      id: 'revenue',
      title: 'Revenue',
      kind: 'collect',
      inputs: [
        {
          name: 'amount',
          schema: { type: 'number' },
          required: true,
          source: 'manual',
        },
      ],
    },
    {
      id: 'approve',
      title: 'Approve the revenue',
      kind: 'decision',
      final: true,
      inputs: [
        {
          name: 'amount',
          schema: { type: 'number' },
          required: true,
          source: { node_id: 'revenue', field: 'output.amount' },
        },
      ],
    },
  ],
};

const ACTOR_ACTIONS = [
  'playbooks:GetPlaybookCase',
  'deciders:GetDecision',
  'deciders:ListDecisions',
  'deciders:AnswerDecision',
];

/**
 * A request serving an actor reaches only the decisions its own work holds,
 * as it reaches only its own cases (`rest/v1/servedActor.ts`).
 */
describe('Decisions a request serving an actor reaches', () => {
  let adminToken: string;
  let projectId: string;
  let playbookId: string;
  let actorToken: string;
  let mine: string;
  let sessionHeld: string;
  let theirs: string;
  let apiOpened: string;

  const asAdmin = () => {
    return authenticatedTestClient(adminToken);
  };

  const actor = async (name: string) => {
    const res = await asAdmin()
      .post('/api/v1/actors')
      .send({ project_id: projectId, name });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  /** The pending decision of a new case of `actorId` once its input is written. */
  const caseDecision = async (actorId: string) => {
    const created = await createPlaybookCase({
      client: asAdmin(),
      playbookId,
      body: { subject: `served-${actorId}`, actor_id: actorId },
    });
    expect(created.status).toBe(201);
    const written = await asAdmin()
      .post(`/api/v1/playbook-cases/${created.body.id}/inputs`)
      .send({
        inputs: [
          {
            node_id: 'revenue',
            name: 'amount',
            value: 10,
            expected_revision: null,
          },
        ],
      });
    expect(written.status).toBe(200);
    await flushPlaybookExecutions();
    const read = await asAdmin().get(
      `/api/v1/playbook-cases/${created.body.id}`
    );
    const node = (
      read.body.nodes as { id: string; decision_id: string }[]
    ).find((each) => {
      return each.id === 'approve';
    })!;
    expect(node.decision_id).toEqual(expect.stringMatching(/^dec_/));
    return node.decision_id;
  };

  const statusOf = async (id: string) => {
    const res = await asAdmin().get(`/api/v1/decisions/${id}`);
    return res.body.status as string;
  };

  beforeAll(async () => {
    process.env.TOOL_ASSERTION_PRIVATE_KEY = crypto
      .generateKeyPairSync('ed25519')
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    const setup = await setupProjectWithUsers({
      prefix: 'decisionservedactor',
      policyActions: [],
    });
    adminToken = setup.adminToken;
    projectId = setup.projectId;

    const playbook = await asAdmin()
      .post('/api/v1/playbooks')
      .send({
        policy_ids: await testGrant({ token: adminToken }),
        project_id: projectId,
        name: 'served-actor-decisions',
        definition: DEFINITION,
      });
    expect(playbook.status).toBe(201);
    playbookId = playbook.body.id;

    const actorA = await actor('A');
    const actorB = await actor('B');
    mine = await caseDecision(actorA);
    const provider = await asAdmin().post('/api/v1/ai-providers').send({
      project_id: projectId,
      name: 'served-actor-provider',
      provider: 'ollama',
      default_model: 'llama3.2',
    });
    const agent = await asAdmin().post('/api/v1/agents').send({
      project_id: projectId,
      ai_provider_id: provider.body.id,
      name: 'served-actor-agent',
    });
    const session = await asAdmin()
      .post('/api/v1/sessions')
      .send({ agent_id: agent.body.id, actor_id: actorA });
    expect(session.status).toBe(201);
    const project = await db.Project.findOne({
      where: { publicId: projectId },
    });
    sessionHeld = (
      await openApproval({
        projectId: project!.id,
        agentId: agent.body.id,
        sessionId: session.body.id,
      })
    ).id;
    theirs = await caseDecision(actorB);
    const opened = await asAdmin()
      .post('/api/v1/decisions')
      .send({
        project_id: projectId,
        answerer: { type: 'person' },
        questions: [
          { type: 'predicate', name: 'ok', instructions: 'Is it ok?' },
        ],
        input: 'x',
      });
    expect(opened.status).toBe(201);
    apiOpened = opened.body.id;

    const policy = await asAdmin()
      .post('/api/v1/policies')
      .send({
        project_id: projectId,
        document: { statement: [{ effect: 'Allow', action: ACTOR_ACTIONS }] },
      });
    expect(policy.status).toBe(201);
    const patched = await asAdmin()
      .patch(`/api/v1/projects/${projectId}`)
      .send({ actor_policy_ids: [policy.body.id] });
    expect(patched.status).toBe(200);
    const minted = await asAdmin()
      .post('/api/v1/actor-tokens')
      .send({
        actor_id: actorA,
        audience: actorTokenAudience(),
        policy_ids: [policy.body.id],
      });
    expect(minted.status).toBe(201);
    actorToken = minted.body.access_token;
  });

  describe('GET /api/v1/decisions/:decision_id', () => {
    test("reads its own case's decision", async () => {
      const res = await authenticatedTestClient(actorToken).get(
        `/api/v1/decisions/${mine}`
      );
      expect(res.status).toBe(200);
      expect(res.body.id).toBe(mine);
    });

    test("reads a decision its own session's turn holds", async () => {
      const res = await authenticatedTestClient(actorToken).get(
        `/api/v1/decisions/${sessionHeld}`
      );
      expect(res.status).toBe(200);
      expect(res.body.source.type).toBe('generation');
    });

    test.each([
      [
        'another actor’s case',
        () => {
          return theirs;
        },
      ],
      [
        'an API-opened decision',
        () => {
          return apiOpened;
        },
      ],
    ])('reads %s as 404', async (_label, id) => {
      const res = await authenticatedTestClient(actorToken).get(
        `/api/v1/decisions/${id()}`
      );
      expect(res.status).toBe(404);
    });

    test('401 without a credential', async () => {
      const res = await testClient.get(`/api/v1/decisions/${mine}`);
      expect(res.status).toBe(401);
    });
  });

  describe('POST /api/v1/decisions/:decision_id/answer', () => {
    test.each([
      [
        'another actor’s case',
        () => {
          return theirs;
        },
      ],
      [
        'an API-opened decision',
        () => {
          return apiOpened;
        },
      ],
    ])('answers %s as 404 and leaves it pending', async (_label, id) => {
      const res = await authenticatedTestClient(actorToken)
        .post(`/api/v1/decisions/${id()}/answer`)
        .send(
          id() === apiOpened
            ? { answers: [{ name: 'ok', value: true }] }
            : approvalAnswer({ approved: true })
        );
      expect(res.status).toBe(404);
      expect(await statusOf(id())).toBe('pending');
    });

    test("answers its own case's decision, as its case says it may", async () => {
      const client = authenticatedTestClient(actorToken);
      const decision = await client.get(`/api/v1/decisions/${mine}`);
      const read = await client.get(
        `/api/v1/playbook-cases/${decision.body.source.id}`
      );
      expect(read.status).toBe(200);
      expect(read.body.nodes).toContainEqual(
        expect.objectContaining({
          decision_id: mine,
          decision_answerable: true,
        })
      );

      const res = await client
        .post(`/api/v1/decisions/${mine}/answer`)
        .send(approvalAnswer({ approved: true }));
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('completed');
    });
  });

  describe('GET /api/v1/decisions', () => {
    test("lists only its own actor's decisions", async () => {
      const res =
        await authenticatedTestClient(actorToken).get('/api/v1/decisions');
      expect(res.status).toBe(200);
      const ids = (res.body.data as { id: string }[]).map((each) => {
        return each.id;
      });
      expect(ids).toEqual(expect.arrayContaining([mine, sessionHeld]));
      expect(ids).not.toContain(theirs);
      expect(ids).not.toContain(apiOpened);
    });

    test('a request serving no actor still lists every decision', async () => {
      const res = await asAdmin().get(
        `/api/v1/decisions?project_id=${projectId}`
      );
      const ids = (res.body.data as { id: string }[]).map((each) => {
        return each.id;
      });
      expect(ids).toEqual(expect.arrayContaining([mine, theirs, apiOpened]));
    });
  });
});
