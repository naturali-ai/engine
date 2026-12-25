import {
  type AgentToolTurn,
  startAgentToolTurn,
} from '../../fixtures/agentToolTurn';
import { testGrant } from '../../fixtures/bootstrap';
import {
  CREATE_PLAYBOOK_CASE_ACTION,
  createPlaybookCase,
  runCaseCreatingTurn,
} from '../../fixtures/playbookCase';

/** `playbook_case_id`: the case a session's tool calls last reached. */

const DEFINITION = {
  nodes: [
    {
      id: 'revenue',
      title: 'Annual revenue',
      kind: 'collect',
      final: true,
      inputs: [
        {
          name: 'annual_revenue',
          schema: { type: 'number', minimum: 0 },
          required: true,
          source: 'manual',
        },
      ],
    },
  ],
};

const inputs = [
  {
    node_id: 'revenue',
    name: 'annual_revenue',
    value: 7,
    expected_revision: null,
  },
];

describe('A session names the playbook case it is working on', () => {
  let turn: AgentToolTurn;
  let playbookId: string;
  let toolName: string;
  let agentId: string;
  let seq = 0;

  const newCase = async (): Promise<string> => {
    seq += 1;
    const res = await createPlaybookCase({
      client: turn.api(),
      playbookId,
      body: { subject: `session-case-${seq}` },
    });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const newSession = async (): Promise<string> => {
    const res = await turn
      .api()
      .post('/api/v1/sessions')
      .send({ agent_id: agentId });
    expect(res.status).toBe(201);
    expect(res.body.playbook_case_id).toBeNull();
    return res.body.id as string;
  };

  const sessionCase = async (sessionId: string): Promise<string | null> => {
    const res = await turn.api().get(`/api/v1/sessions/${sessionId}`);
    expect(res.status).toBe(200);
    return res.body.playbook_case_id as string | null;
  };

  /** One turn of the session whose agent makes `action` with `args`. */
  const calls = async (args: {
    sessionId: string;
    action: string;
    args: Record<string, unknown>;
  }) => {
    const message = await turn
      .api()
      .post(`/api/v1/sessions/${args.sessionId}/messages`)
      .send({
        message: JSON.stringify({
          calls: [{ name: `${toolName}_${args.action}`, args: args.args }],
        }),
      });
    expect(message.status).toBe(201);
    const generated = await turn
      .api()
      .post(`/api/v1/sessions/${args.sessionId}/generate?wait=true`)
      .send({});
    expect(generated.status).toBe(200);
    expect(generated.body.status).toBe('completed');
  };

  beforeAll(async () => {
    process.env.PLAYBOOK_WORKER_DISABLED = 'true';
    turn = await startAgentToolTurn({ prefix: 'sessionplaybookcase' });
    const playbook = await turn
      .api()
      .post('/api/v1/playbooks')
      .send({
        policy_ids: await testGrant({ token: turn.adminToken }),
        project_id: turn.projectId,
        name: turn.unique('session-case'),
        definition: DEFINITION,
      });
    expect(playbook.status).toBe(201);
    playbookId = playbook.body.id;
    const tool = await turn.createTool({
      type: 'builtin',
      execute: undefined,
      parameters: undefined,
      actions: [
        CREATE_PLAYBOOK_CASE_ACTION,
        'get-playbook-case',
        'get-playbook-case-missing',
        'write-playbook-case-inputs',
        'list-playbook-cases',
      ],
    });
    toolName = tool.name;
    agentId = await turn.createAgent({ tool_bindings: [{ tool_id: tool.id }] });
  });

  afterAll(async () => {
    delete process.env.PLAYBOOK_WORKER_DISABLED;
    await turn.close();
  });

  test('a case the turn opens is named before anything is written in it', async () => {
    const actor = await turn
      .api()
      .post('/api/v1/actors')
      .send({ project_id: turn.projectId, name: 'Session case actor' });
    expect(actor.status).toBe(201);
    const sessionId = await newSession();
    const open = () => {
      return runCaseCreatingTurn(() => {
        return calls({
          sessionId,
          action: CREATE_PLAYBOOK_CASE_ACTION,
          args: {
            playbook_id: playbookId,
            subject: 'opened-in-a-turn',
            actor_id: actor.body.id,
            reuse_existing: true,
          },
        });
      });
    };
    await open();
    const listed = await turn
      .api()
      .get('/api/v1/playbook-cases?subject=opened-in-a-turn');
    expect(listed.body.data).toHaveLength(1);
    expect(await sessionCase(sessionId)).toBe(listed.body.data[0].id);

    // Opened again, it is the session's case once more.
    await calls({
      sessionId,
      action: 'get-playbook-case',
      args: { case_id: await newCase() },
    });
    await open();

    const sessions = await turn
      .api()
      .get(`/api/v1/sessions?agent_id=${agentId}`);
    expect(
      sessions.body.data.find((row: { id: string }) => {
        return row.id === sessionId;
      }).playbook_case_id
    ).toBe(listed.body.data[0].id);
  });

  test.each([
    ['get-playbook-case', {}],
    ['get-playbook-case-missing', {}],
    ['write-playbook-case-inputs', { inputs }],
  ])('%s moves the session to its case', async (action, args) => {
    const sessionId = await newSession();
    const first = await newCase();
    const second = await newCase();
    await calls({
      sessionId,
      action: 'get-playbook-case',
      args: { case_id: first },
    });
    expect(await sessionCase(sessionId)).toBe(first);
    await calls({ sessionId, action, args: { case_id: second, ...args } });
    expect(await sessionCase(sessionId)).toBe(second);
  });

  test('a listing, a case that does not exist and a call outside the session move nothing', async () => {
    const sessionId = await newSession();
    const first = await newCase();
    const other = await newCase();
    await calls({
      sessionId,
      action: 'get-playbook-case',
      args: { case_id: first },
    });
    await calls({ sessionId, action: 'list-playbook-cases', args: {} });
    await calls({
      sessionId,
      action: 'get-playbook-case',
      args: { case_id: 'pbk_case_doesnotexist0000' },
    });
    const direct = await turn.api().get(`/api/v1/playbook-cases/${other}`);
    expect(direct.status).toBe(200);
    expect(await sessionCase(sessionId)).toBe(first);
  });

  test('deleting the case leaves the session without one', async () => {
    const sessionId = await newSession();
    const caseId = await newCase();
    await calls({
      sessionId,
      action: 'get-playbook-case',
      args: { case_id: caseId },
    });
    const deleted = await turn.api().delete(`/api/v1/playbook-cases/${caseId}`);
    expect(deleted.status).toBe(204);
    expect(await sessionCase(sessionId)).toBeNull();
  });
});
