import { setupProjectWithUsers, testGrant } from '../../fixtures/bootstrap';
import {
  type ChatRequest,
  createTurnScript,
  requestsOfTurn,
  startChatCompletionStub,
} from '../../fixtures/chatCompletionStub';
import { createPlaybookCase } from '../../fixtures/playbookCase';
import { authenticatedTestClient } from '../../testClient';

/**
 * Reading a playbook's knowledge needs `knowledge:SearchKnowledge` in its
 * `policy_ids`. A definition declaring knowledge they do not allow is a
 * `KNOWLEDGE_NOT_GRANTED` problem, and a case turn whose grant denies it says
 * so in the turn's system prompt, which its transcript records.
 */
const script = createTurnScript();
const stubPromise = startChatCompletionStub({ reply: script.reply });

const definition = {
  knowledge: { document_paths: ['/handbook/'] },
  nodes: [
    {
      id: 'regime',
      title: 'Regime',
      kind: 'collect',
      final: true,
      knowledge: { document_paths: ['/regimes/'] },
      inputs: [
        {
          name: 'regime',
          schema: { type: 'string' },
          required: true,
          source: 'manual',
        },
      ],
    },
  ],
};

const NOT_GRANTED = [
  { code: 'KNOWLEDGE_NOT_GRANTED', path: 'definition.knowledge' },
  { code: 'KNOWLEDGE_NOT_GRANTED', path: 'definition.nodes[0].knowledge' },
];

const codesOf = (problems: { code: string; path: string }[]) => {
  return problems
    .map(({ code, path }) => {
      return { code, path };
    })
    .filter(({ code }) => {
      return code === 'KNOWLEDGE_NOT_GRANTED';
    });
};

const ALLOW_ALL = { effect: 'Allow', action: ['*'] };
const DENY_KNOWLEDGE = {
  effect: 'Deny',
  action: ['knowledge:SearchKnowledge'],
};

describe('Playbook knowledge its policy_ids do not grant', () => {
  let adminToken: string;
  let projectId: string;
  let noKnowledge: string;
  let seq = 0;

  const asAdmin = () => {
    return authenticatedTestClient(adminToken);
  };

  const create = async (path: string, body: Record<string, unknown>) => {
    const res = await asAdmin()
      .post(path)
      .send({ project_id: projectId, ...body });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const policy = (statement: object[]) => {
    return create('/api/v1/policies', { document: { statement } });
  };

  const createPlaybook = (policyIds: string[]) => {
    seq += 1;
    return asAdmin()
      .post('/api/v1/playbooks')
      .send({
        project_id: projectId,
        name: `knowledge-grant-${seq}`,
        policy_ids: policyIds,
        definition,
      });
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'pbkknowledgegrant',
      policyActions: [],
    });
    adminToken = setup.adminToken;
    projectId = setup.projectId;
    noKnowledge = await policy([ALLOW_ALL, DENY_KNOWLEDGE]);
  });

  describe('POST /api/v1/playbooks/validate', () => {
    test('reports each knowledge its policy_ids do not let it read', async () => {
      const res = await asAdmin()
        .post('/api/v1/playbooks/validate')
        .send({ project_id: projectId, policy_ids: [noKnowledge], definition });

      expect(res.status).toBe(200);
      expect(res.body.valid).toBe(false);
      expect(codesOf(res.body.problems)).toEqual(NOT_GRANTED);
      expect(res.body.problems[0].message).toContain(
        'knowledge:SearchKnowledge'
      );
    });

    test('answers valid when policy_ids allow the search', async () => {
      const res = await asAdmin()
        .post('/api/v1/playbooks/validate')
        .send({
          project_id: projectId,
          policy_ids: await testGrant({ token: adminToken }),
          definition,
        });

      expect(res.body).toEqual({ valid: true, problems: [] });
    });
  });

  describe('POST /api/v1/playbooks', () => {
    test('refuses knowledge its policy_ids do not let it read', async () => {
      const res = await createPlaybook([noKnowledge]);

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('PLAYBOOK_VALIDATION_FAILED');
      expect(codesOf(res.body.error.meta.problems)).toEqual(NOT_GRANTED);
    });
  });

  describe('PATCH /api/v1/playbooks/:playbook_id', () => {
    test('refuses policy_ids that do not let its knowledge be read', async () => {
      const created = await createPlaybook(
        await testGrant({ token: adminToken })
      );
      expect(created.status).toBe(201);

      const res = await asAdmin()
        .patch(`/api/v1/playbooks/${created.body.id}`)
        .send({ policy_ids: [noKnowledge] });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('PLAYBOOK_VALIDATION_FAILED');
      expect(codesOf(res.body.error.meta.problems)).toEqual(NOT_GRANTED);
    });
  });

  describe('a case turn', () => {
    const systemText = (request: ChatRequest): string => {
      return request.messages
        .filter((message) => {
          return message.role === 'system';
        })
        .map((message) => {
          return JSON.stringify(message.content);
        })
        .join('\n');
    };

    test('records the knowledge its playbook version may not read', async () => {
      const providerId = await create('/api/v1/ai-providers', {
        name: 'stub',
        provider: 'ollama',
        default_model: 'stub-model',
        base_url: (await stubPromise).baseUrl,
      });
      const actorId = await create('/api/v1/actors', { name: 'A' });
      const caseTool = await create('/api/v1/tools', {
        name: `cases_${crypto.randomUUID().slice(0, 8)}`,
        type: 'builtin',
        actions: ['get-playbook-case-missing'],
      });
      const agentId = await create('/api/v1/agents', {
        ai_provider_id: providerId,
        name: 'case-agent',
        tool_bindings: [{ tool_id: caseTool }],
      });
      const granted = await policy([ALLOW_ALL]);
      const playbook = await createPlaybook([granted]);
      expect(playbook.status).toBe(201);
      const created = await createPlaybookCase({
        client: asAdmin(),
        playbookId: playbook.body.id,
        body: { subject: 'client', actor_id: actorId },
      });
      expect(created.status).toBe(201);
      const caseId = created.body.id as string;
      const revoked = await asAdmin()
        .put(`/api/v1/policies/${granted}`)
        .send({ document: { statement: [ALLOW_ALL, DENY_KNOWLEDGE] } });
      expect(revoked.status).toBe(200);
      const session = await asAdmin()
        .post('/api/v1/sessions')
        .send({ agent_id: agentId, actor_id: actorId });
      expect(session.status).toBe(201);
      const marker = script.arm([]);
      const message = await asAdmin()
        .post(`/api/v1/sessions/${session.body.id}/messages`)
        .send({ message: `Continue case ${caseId}. ${marker}` });
      expect(message.status).toBe(201);

      const generated = await asAdmin()
        .post(`/api/v1/sessions/${session.body.id}/generate?wait=true`)
        .send({});

      expect(generated.status).toBe(200);
      const [request] = requestsOfTurn({
        requests: (await stubPromise).requests,
        marker,
      });
      const denial = `Case ${caseId}: playbook ${playbook.body.name} (playbook_id ${playbook.body.id}, version 1) declares knowledge, but its policy_ids do not allow knowledge:SearchKnowledge.`;
      expect(systemText(request)).toContain(denial);
      const transcript = await asAdmin().get(
        `/api/v1/generations/${generated.body.generation_id}/transcript`
      );
      expect(transcript.status).toBe(200);
      expect(JSON.stringify(transcript.body.input)).toContain(denial);
    });
  });
});
