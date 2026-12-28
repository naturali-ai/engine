import { flushPlaybookExecutions } from 'src/lib/playbookWorker';

import {
  createScopedPrincipal,
  setupProjectWithUsers,
  testGrant,
} from '../../fixtures/bootstrap';
import { createPlaybookCase } from '../../fixtures/playbookCase';
import { createPlaybookTool } from '../../fixtures/playbookExecutors';
import { authenticatedTestClient, testClient } from '../../testClient';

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
  let playbookId: string;
  let seq = 0;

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
    const admin = authenticatedTestClient(adminToken);

    writerToken = await createScopedPrincipal({
      adminToken,
      projectId: setup.projectId,
      username: 'casewriter',
      actions: [
        'playbooks:GetPlaybookCase',
        'playbooks:WritePlaybookCaseInputs',
      ],
    });

    const playbook = await admin.post('/api/v1/playbooks').send({
      policy_ids: await testGrant({ token: adminToken }),
      project_id: setup.projectId,
      name: 'petitions',
      definition: definitionOf(
        await createPlaybookTool({
          token: adminToken,
          projectId: setup.projectId,
          name: 'down-tool',
        })
      ),
    });
    expect(playbook.status).toBe(201);
    playbookId = playbook.body.id;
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
