import { flushPlaybookExecutions } from 'src/lib/playbookWorker';

import {
  createScopedPrincipal,
  setupProjectWithUsers,
  testGrant,
} from '../../fixtures/bootstrap';
import { createPlaybookCase } from '../../fixtures/playbookCase';
import { createPlaybookTool } from '../../fixtures/playbookExecutors';
import { authenticatedTestClient, loginAs, testClient } from '../../testClient';

const CASE_ACTIONS = [
  'playbooks:GetPlaybookCase',
  'playbooks:WritePlaybookCaseInputs',
  'playbooks:GetPlaybookCaseMissing',
];

/** A petition's text, read by four nodes. */
const TEXT = 'The claimant asks for the refund. '.repeat(441);

const manual = (name: string, required = true) => {
  return { name, schema: { type: 'string' }, required, source: 'manual' };
};

const petitionText = () => {
  return {
    name: 'text',
    schema: { type: 'string' },
    required: true,
    source: { node_id: 'petition', field: 'output.text' },
  };
};

const definitionOf = (downToolId: string) => {
  return {
    instructions: 'Work one petition at a time.',
    nodes: [
      {
        id: 'petition',
        title: 'Petition',
        instructions: 'Never summarize the text.',
        kind: 'collect',
        inputs: [manual('text'), manual('court', false)],
      },
      {
        id: 'claims',
        title: 'Claims',
        instructions: 'One claim per line.',
        kind: 'collect',
        inputs: [petitionText(), manual('claims')],
      },
      {
        id: 'risks',
        title: 'Risks',
        kind: 'collect',
        final: true,
        inputs: [petitionText(), manual('risks')],
      },
      {
        id: 'approval',
        title: 'Approval',
        kind: 'decision',
        inputs: [petitionText()],
      },
      {
        id: 'draft',
        title: 'Draft',
        kind: 'execute',
        final: true,
        inputs: [
          petitionText(),
          {
            name: 'claims',
            schema: { type: 'string' },
            required: true,
            source: { node_id: 'claims', field: 'output.claims' },
          },
        ],
        executor: { type: 'tool', id: downToolId },
      },
    ],
  };
};

type CaseBody = {
  revision: number;
  nodes: { id: string; state: string; decision_id: string | null }[];
};

const nodeOf = (body: CaseBody, id: string) => {
  return body.nodes.find((node) => {
    return node.id === id;
  });
};

const idsOf = (body: CaseBody) => {
  return body.nodes.map((node) => {
    return node.id;
  });
};

const timesIn = (body: unknown, value: string) => {
  return JSON.stringify(body).split(value).length - 1;
};

describe('Playbook case answers', () => {
  let adminToken: string;
  let userToken: string;
  let writerToken: string;
  let creatorToken: string;
  let projectId: string;
  let toolId: string;
  let playbookId: string;
  let seq = 0;

  const newPlaybook = async (definition: Record<string, unknown>) => {
    seq += 1;
    const res = await authenticatedTestClient(adminToken)
      .post('/api/v1/playbooks')
      .send({
        policy_ids: await testGrant({ token: adminToken }),
        project_id: projectId,
        name: `petitions-${seq}`,
        definition,
      });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const write = (args: {
    caseId: string;
    inputs: [node: string, name: string, value: string, read: number | null][];
    body?: Record<string, unknown>;
    token?: string;
  }) => {
    return authenticatedTestClient(args.token ?? userToken)
      .post(`/api/v1/playbook-cases/${args.caseId}/inputs`)
      .send({
        inputs: args.inputs.map(([node_id, name, value, read]) => {
          return { node_id, name, value, expected_revision: read };
        }),
        ...args.body,
      });
  };

  const read = (caseId: string, query = '', token = userToken) => {
    return authenticatedTestClient(token).get(
      `/api/v1/playbook-cases/${caseId}${query}`
    );
  };

  const newCase = async () => {
    seq += 1;
    const res = await createPlaybookCase({
      client: authenticatedTestClient(adminToken),
      playbookId,
      body: { subject: `client-${seq}` },
    });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  /** A case holding the petition's text at revision 1, settled. */
  const caseWithText = async () => {
    const caseId = await newCase();
    const res = await write({
      caseId,
      inputs: [['petition', 'text', TEXT, null]],
    });
    expect(res.status).toBe(200);
    await flushPlaybookExecutions();
    return caseId;
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'caseanswers',
      policyActions: CASE_ACTIONS,
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;
    projectId = setup.projectId;

    writerToken = await createScopedPrincipal({
      adminToken,
      projectId,
      username: 'casewriter',
      actions: [
        'playbooks:GetPlaybookCase',
        'playbooks:WritePlaybookCaseInputs',
      ],
    });

    creatorToken = await createScopedPrincipal({
      adminToken,
      projectId,
      username: 'casecreator',
      actions: ['playbooks:CreatePlaybookCase'],
    });
    toolId = await createPlaybookTool({
      token: adminToken,
      projectId,
      name: 'down-tool',
    });
    playbookId = await newPlaybook(definitionOf(toolId));
  });

  describe('POST /api/v1/playbook-cases/{case_id}/inputs with view: changes', () => {
    test('answers the new revision and what the case needs next, without a value', async () => {
      const caseId = await newCase();
      const res = await write({
        caseId,
        inputs: [['petition', 'text', TEXT, null]],
        body: { view: 'changes', wait: true },
      });

      expect(res.status).toBe(200);
      expect(timesIn(res.body, TEXT)).toBe(0);
      expect(nodeOf(res.body, 'petition')).toEqual({
        id: 'petition',
        state: 'done',
        missing: [],
        blocked_by: [],
        run: null,
        decision_id: null,
        decision_answerable: null,
        inputs: [
          { name: 'text', revision: 1 },
          { name: 'court', revision: null },
        ],
        output: { revision: 2 },
      });
      const approval = nodeOf(res.body, 'approval');
      expect(approval).toMatchObject({
        state: 'ready',
        decision_id: expect.stringMatching(/^dec_/),
        decision_answerable: false,
        inputs: [
          {
            name: 'text',
            source: { node_id: 'petition', field: 'output.text' },
            revision: 2,
          },
        ],
        output: null,
      });
      const missing = (node_id: string, input: string, required = true) => {
        const schema = { type: 'string' };
        return { case_id: caseId, node_id, input, schema, required };
      };
      // The unset optional input holds nothing back, so what follows it shows.
      expect(res.body.next).toEqual({
        inputs: [
          missing('petition', 'court', false),
          missing('risks', 'risks'),
          missing('claims', 'claims'),
        ],
        decisions: [
          {
            node_id: 'approval',
            decision_id: approval?.decision_id,
            decision_answerable: false,
          },
        ],
        instructions: [
          {
            case_id: caseId,
            node_id: 'petition',
            text: 'Never summarize the text.',
          },
          { case_id: caseId, node_id: 'claims', text: 'One claim per line.' },
        ],
      });
    });

    test('lists an input two final nodes wait for once, and nothing past a required one', async () => {
      const res = await write({
        caseId: await newCase(),
        inputs: [['petition', 'court', 'STJ', null]],
        body: { view: 'changes', wait: true },
      });

      expect(res.status).toBe(200);
      expect(res.body.next.inputs).toHaveLength(1);
      expect(res.body.next.inputs[0]).toMatchObject({
        node_id: 'petition',
        input: 'text',
        required: true,
      });
      expect(res.body.next.decisions).toEqual([]);
    });

    test('answers only the nodes the write changed, a failed one included', async () => {
      const caseId = await caseWithText();
      const res = await write({
        caseId,
        inputs: [['claims', 'claims', 'Refund', null]],
        body: { view: 'changes', wait: true },
      });

      expect(res.status).toBe(200);
      expect(idsOf(res.body)).toEqual(['claims', 'draft']);
      expect(nodeOf(res.body, 'draft')?.state).toBe('failed');
    });

    test('answers the node of a write that changed nothing', async () => {
      const caseId = await caseWithText();
      const res = await write({
        caseId,
        inputs: [['petition', 'text', TEXT, 1]],
        body: { view: 'changes' },
      });

      expect(res.status).toBe(200);
      expect(idsOf(res.body)).toEqual(['petition']);
    });

    test('refuses a caller that may not read what is missing, and writes nothing', async () => {
      const caseId = await newCase();
      const inputs: Parameters<typeof write>[0]['inputs'] = [
        ['petition', 'text', TEXT, null],
      ];
      const refused = await write({
        caseId,
        inputs,
        body: { view: 'changes' },
        token: writerToken,
      });
      expect(refused.status).toBe(403);
      expect((await read(caseId)).body.revision).toBe(0);

      const allowed = await write({ caseId, inputs, token: writerToken });
      expect(allowed.status).toBe(200);
    });

    test('returns 400 for another view', async () => {
      const res = await write({
        caseId: await newCase(),
        inputs: [['petition', 'text', TEXT, null]],
        body: { view: 'all' },
      });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('without view, answers every node with its values', async () => {
      const caseId = await newCase();
      const res = await write({
        caseId,
        inputs: [['petition', 'text', TEXT, null]],
      });
      expect(res.status).toBe(200);
      expect(res.body.next).toBeUndefined();
      expect(idsOf(res.body)).toEqual([
        'petition',
        'claims',
        'risks',
        'approval',
        'draft',
      ]);
      expect(nodeOf(res.body, 'petition')).toMatchObject({
        inputs: [
          { name: 'text', value: TEXT, revision: 1 },
          { name: 'court', value: null, revision: null },
        ],
      });
    });
  });

  describe('POST /api/v1/playbooks/{playbook_id}/cases with view: changes', () => {
    const newActor = async () => {
      seq += 1;
      const res = await authenticatedTestClient(adminToken)
        .post('/api/v1/actors')
        .send({ project_id: projectId, name: `client-${seq}` });
      expect(res.status).toBe(201);
      return res.body.id as string;
    };

    const open = async (args: {
      actorId: string;
      playbook?: string;
      body?: Record<string, unknown>;
      token?: string;
    }) => {
      return createPlaybookCase({
        client: authenticatedTestClient(args.token ?? adminToken),
        playbookId: args.playbook ?? playbookId,
        body: {
          subject: 'entry',
          actor_id: args.actorId,
          reuse_existing: true,
          view: 'changes',
          ...args.body,
        },
      });
    };

    const casesOf = async (actorId: string) => {
      const res = await authenticatedTestClient(adminToken)
        .get('/api/v1/playbook-cases')
        .query({ project_id: projectId, actor_id: actorId });
      expect(res.status).toBe(200);
      return res.body.data as { id: string }[];
    };

    /** Opens a case, writes `inputs` to it and opens it again. */
    const reopened = async (args: {
      playbook?: string;
      inputs: Parameters<typeof write>[0]['inputs'];
      body?: Record<string, unknown>;
      actorId?: string;
    }) => {
      const actorId = args.actorId ?? (await newActor());
      const created = await open({ ...args, actorId });
      expect(created.status).toBe(201);
      if (args.inputs.length > 0) {
        const written = await write({
          caseId: created.body.id,
          inputs: args.inputs,
          token: adminToken,
        });
        expect(written.status).toBe(200);
        await flushPlaybookExecutions();
      }
      const res = await open({ ...args, actorId });
      expect(res.status).toBe(200);
      expect(res.body.id).toBe(created.body.id);
      return res;
    };

    /** `check` always fails, and the final node waits for it. */
    const failingDefinition = () => {
      return {
        nodes: [
          { id: 'note', title: 'N', kind: 'collect', inputs: [manual('note')] },
          {
            id: 'check',
            title: 'Check',
            kind: 'execute',
            inputs: [
              {
                ...manual('note'),
                source: { node_id: 'note', field: 'output.note' },
              },
            ],
            executor: { type: 'tool', id: toolId },
          },
          {
            id: 'end',
            title: 'End',
            kind: 'collect',
            final: true,
            inputs: [
              {
                ...manual('checked'),
                source: { node_id: 'check', field: 'output.checked' },
              },
            ],
          },
        ],
      };
    };

    test('answers a created case with its final nodes, and its playbook instructions in next', async () => {
      const res = await open({ actorId: await newActor() });

      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        id: expect.stringMatching(/^pbk_case_/),
        subject: 'entry',
        revision: 0,
        automation_status: 'idle',
      });
      expect(idsOf(res.body)).toEqual(['risks', 'draft']);
      expect(nodeOf(res.body, 'risks')).toMatchObject({
        state: 'blocked',
        blocked_by: ['petition'],
        output: null,
      });
      const caseId = res.body.id;
      expect(
        res.body.next.inputs.map((input: { input: string }) => {
          return input.input;
        })
      ).toEqual(['text', 'court']);
      expect(res.body.next.decisions).toEqual([]);
      expect(res.body.next.instructions).toEqual([
        {
          case_id: caseId,
          node_id: null,
          text: 'Work one petition at a time.',
        },
        {
          case_id: caseId,
          node_id: 'petition',
          text: 'Never summarize the text.',
        },
      ]);
    });

    test('answers a filled case without a value, with the decision it awaits', async () => {
      const res = await reopened({
        inputs: [['petition', 'text', TEXT, null]],
      });

      expect(timesIn(res.body, TEXT)).toBe(0);
      expect(idsOf(res.body)).toEqual(['risks', 'approval', 'draft']);
      const decisionId = nodeOf(res.body, 'approval')?.decision_id;
      expect(decisionId).toMatch(/^dec_/);
      expect(res.body.next.decisions).toEqual([
        {
          node_id: 'approval',
          decision_id: decisionId,
          decision_answerable: true,
        },
      ]);
      expect(res.body.next.instructions[0].node_id).toBeNull();
    });

    test('says a case is finished by its final nodes', async () => {
      const res = await reopened({
        playbook: await newPlaybook({
          nodes: [
            {
              id: 'note',
              title: 'Note',
              kind: 'collect',
              final: true,
              inputs: [manual('note')],
            },
            { id: 'aside', title: 'A', kind: 'collect', inputs: [manual('a')] },
          ],
        }),
        inputs: [['note', 'note', TEXT, null]],
      });

      expect(res.body.nodes).toHaveLength(1);
      expect(nodeOf(res.body, 'note')).toMatchObject({
        state: 'done',
        inputs: [{ name: 'note', revision: 1 }],
        output: { revision: 2 },
      });
      expect(timesIn(res.body, TEXT)).toBe(0);
      expect(res.body.next).toEqual({
        inputs: [],
        decisions: [],
        instructions: [],
      });
    });

    test('names the failed node that holds the case, though it is not final', async () => {
      const res = await reopened({
        playbook: await newPlaybook(failingDefinition()),
        inputs: [['note', 'note', 'x', null]],
      });

      expect(res.body.next.inputs).toEqual([]);
      expect(idsOf(res.body)).toEqual(['check', 'end']);
      expect(nodeOf(res.body, 'check')?.state).toBe('failed');
    });

    test('names the upstream node held by another case', async () => {
      const actorId = await newActor();
      const base = await newPlaybook(failingDefinition());
      await reopened({
        actorId,
        playbook: base,
        inputs: [['note', 'note', 'x', null]],
      });
      const res = await reopened({
        actorId,
        playbook: await newPlaybook({
          upstreams: [{ name: 'base', playbook_id: base }],
          nodes: [
            {
              id: 'pull',
              title: 'Pull',
              kind: 'upstream',
              upstream: { name: 'base', node_id: 'check' },
              inputs: [],
            },
            {
              id: 'end',
              title: 'End',
              kind: 'collect',
              final: true,
              inputs: [
                {
                  ...manual('checked'),
                  source: { node_id: 'pull', field: 'output.checked' },
                },
              ],
            },
          ],
        }),
        inputs: [],
      });

      expect(res.body.next.inputs).toEqual([]);
      expect(idsOf(res.body)).toEqual(['pull', 'end']);
      expect(nodeOf(res.body, 'pull')).toMatchObject({
        state: 'blocked',
        blocked_by: ['base.check'],
      });
    });

    test('answers every node of a playbook with no final one', async () => {
      const res = await open({
        actorId: await newActor(),
        playbook: await newPlaybook({
          instructions: 'No end.',
          nodes: [
            { id: 'a', title: 'A', kind: 'collect', inputs: [manual('a')] },
          ],
        }),
      });

      expect(nodeOf(res.body, 'a')).toMatchObject({ missing: ['a'] });
      expect(res.body.next.instructions).toEqual([
        { case_id: res.body.id, node_id: null, text: 'No end.' },
      ]);
    });

    test('refuses a caller that may not read what is missing, and creates nothing', async () => {
      const actorId = await newActor();
      const refused = await open({ actorId, token: creatorToken });
      expect(refused.status).toBe(403);
      expect(refused.body.error.code).toBe('FORBIDDEN');
      expect(await casesOf(actorId)).toEqual([]);

      const allowed = await open({
        actorId,
        token: creatorToken,
        body: { view: 'case' },
      });
      expect(allowed.status).toBe(201);
    });

    test('refuses an existing case a policy denies the missing read of', async () => {
      const actorId = await newActor();
      const created = await open({ actorId });
      const admin = authenticatedTestClient(adminToken);
      const policy = await admin.post('/api/v1/policies').send({
        document: {
          statement: [
            {
              effect: 'Allow',
              action: [
                'playbooks:CreatePlaybookCase',
                'playbooks:GetPlaybookCaseMissing',
              ],
              resource: [`srn:project/${projectId}`],
            },
            {
              effect: 'Deny',
              action: ['playbooks:GetPlaybookCaseMissing'],
              resource: [created.body.srn],
            },
          ],
        },
      });
      expect(policy.status).toBe(201);
      const user = await admin
        .post('/api/v1/users')
        .send({ username: 'casedenied', password: 'casedeniedpass' });
      const attached = await admin
        .put(`/api/v1/users/${user.body.id}/policies`)
        .send({ policy_ids: [policy.body.id] });
      expect(attached.status).toBeLessThan(300);
      const token = await loginAs('casedenied', 'casedeniedpass');

      const refused = await open({ actorId, token });
      expect(refused.status).toBe(403);
      expect(refused.body.nodes).toBeUndefined();

      const other = await open({ actorId: await newActor(), token });
      expect(other.status).toBe(201);
    });

    test('returns 400 for another view', async () => {
      const actorId = await newActor();
      const res = await open({ actorId, body: { view: 'all' } });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expect(await casesOf(actorId)).toEqual([]);
    });

    test('returns 401 without a token', async () => {
      const res = await createPlaybookCase({
        client: testClient,
        playbookId,
        body: { subject: 'entry', view: 'changes' },
      });
      expect(res.status).toBe(401);
    });

    test('without view, answers every node with its values', async () => {
      const actorId = await newActor();
      const caseId = (await open({ actorId })).body.id;
      await write({
        caseId,
        inputs: [['petition', 'text', TEXT, null]],
        token: adminToken,
      });
      await flushPlaybookExecutions();
      const res = await open({ actorId, body: { view: undefined } });

      expect(res.status).toBe(200);
      expect(res.body.next).toBeUndefined();
      expect(res.body).toEqual((await read(caseId, '', adminToken)).body);
      expect(timesIn(res.body, TEXT)).toBe(6);
    });
  });

  describe('GET /api/v1/playbook-cases/{case_id} narrowed', () => {
    test('with node_id and input, answers one value and its revision', async () => {
      const caseId = await caseWithText();
      const res = await read(caseId, '?node_id=petition&input=text');

      expect(res.status).toBe(200);
      expect(res.body.nodes).toEqual([
        {
          id: 'petition',
          state: 'done',
          missing: [],
          blocked_by: [],
          run: null,
          decision_id: null,
          decision_answerable: null,
          inputs: [{ name: 'text', value: TEXT, revision: 1 }],
        },
      ]);
      expect(timesIn(res.body, TEXT)).toBe(1);
    });

    test('over every node, gives a value several nodes read once', async () => {
      const caseId = await caseWithText();
      const whole = await read(caseId);
      const res = await read(
        caseId,
        '?node_id=petition&node_id=claims&node_id=risks&node_id=approval&node_id=draft'
      );

      expect(res.status).toBe(200);
      expect(timesIn(whole.body, TEXT)).toBe(6);
      expect(timesIn(res.body, TEXT)).toBe(1);
      expect(nodeOf(res.body, 'petition')).toMatchObject({
        output: { revision: 2 },
      });
      expect(nodeOf(res.body, 'claims')).toMatchObject({
        inputs: [
          {
            name: 'text',
            source: { node_id: 'petition', field: 'output.text' },
            revision: 2,
          },
          { name: 'claims', value: null, revision: null },
        ],
        output: null,
      });
    });

    test.each([
      ['an unknown node', '?node_id=nope'],
      ['an input none of the nodes declares', '?node_id=petition&input=risks'],
      ['an input without node_id', '?input=text'],
      ['an empty node_id', '?node_id='],
    ])('returns 400 for %s', async (_name, query) => {
      const res = await read(await newCase(), query);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('returns 401 without a token', async () => {
      const res = await testClient.get(
        `/api/v1/playbook-cases/${await newCase()}?node_id=petition`
      );
      expect(res.status).toBe(401);
    });
  });
});
