import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient, testClient } from '../../testClient';

/**
 * An agent write is refused when its `policy_ids` allow an action a bound tool
 * performs but not what that action's route also checks: a `search-knowledge`
 * query is embedded, so it needs `embeddings:CreateEmbeddings` too. An action
 * allowed on no resource passes the write, and validation warns of it. A grant
 * scoped to some resources passes; the turn checks the target a call names.
 */
const SEARCH_ONLY = ['knowledge:SearchKnowledge'];
const SEARCH_AND_EMBED = [
  'knowledge:SearchKnowledge',
  'embeddings:CreateEmbeddings',
];

let adminToken: string;
let noPermToken: string;
let projectId: string;
let providerId: string;
let toolId: string;
let searchOnlyPolicyId: string;
let searchAndEmbedPolicyId: string;
let answerToolId: string;
let counter = 0;

const admin = () => {
  return authenticatedTestClient(adminToken);
};

const name = () => {
  counter += 1;
  return `agc-${String(counter)}`;
};

const document = (action: string[]) => {
  return { statement: [{ effect: 'Allow', action }] };
};

const createPolicy = async (
  action: string[] | { statement: Record<string, unknown>[] }
): Promise<string> => {
  const res = await admin()
    .post('/api/v1/policies')
    .send({
      project_id: projectId,
      document: Array.isArray(action) ? document(action) : action,
    });
  expect(res.status).toBe(201);
  return res.body.id;
};

const agentBody = (body: Record<string, unknown>) => {
  return {
    project_id: projectId,
    ai_provider_id: providerId,
    name: name(),
    ...body,
  };
};

const expectEmbeddingsNotHeld = (res: {
  status: number;
  body: { error: { code: string; meta: Record<string, unknown> } };
}) => {
  expect(res.status).toBe(403);
  expect(res.body.error.code).toBe('ACTION_NOT_HELD');
  expect(res.body.error.meta).toEqual({
    action: 'embeddings:CreateEmbeddings',
    resource: expect.stringContaining(`srn:project/${projectId}`),
    tool_id: toolId,
  });
};

beforeAll(async () => {
  const setup = await setupProjectWithUsers({
    prefix: 'agentgrant',
    policyActions: ['agents:GetAgent'],
    createNoPermUser: true,
  });
  adminToken = setup.adminToken;
  noPermToken = setup.noPermToken as string;
  projectId = setup.projectId;

  providerId = (
    await admin().post('/api/v1/ai-providers').send({
      project_id: projectId,
      name: 'agc-provider',
      provider: 'ollama',
      default_model: 'stub-model',
    })
  ).body.id;
  const tool = await admin()
    .post('/api/v1/tools')
    .send({
      project_id: projectId,
      name: 'agc-search',
      type: 'builtin',
      actions: ['search-knowledge'],
    });
  expect(tool.status).toBe(201);
  toolId = tool.body.id;
  const answerTool = await admin()
    .post('/api/v1/tools')
    .send({
      project_id: projectId,
      name: 'agc-answer',
      type: 'builtin',
      actions: ['answer-decision'],
    });
  expect(answerTool.status).toBe(201);
  answerToolId = answerTool.body.id;
  searchOnlyPolicyId = await createPolicy(SEARCH_ONLY);
  searchAndEmbedPolicyId = await createPolicy(SEARCH_AND_EMBED);
});

describe('POST /api/v1/agents', () => {
  test('creates an agent whose policies allow what its tools perform', async () => {
    const res = await admin()
      .post('/api/v1/agents')
      .send(
        agentBody({
          policy_ids: [searchAndEmbedPolicyId],
          tool_bindings: [{ tool_id: toolId }],
        })
      );

    expect(res.status).toBe(201);
    expect(res.body.id).toBeDefined();
    expect(res.body.policy_ids).toEqual([searchAndEmbedPolicyId]);
  });

  test('refuses a search-knowledge tool under policies without embeddings', async () => {
    const res = await admin()
      .post('/api/v1/agents')
      .send(
        agentBody({
          policy_ids: [searchOnlyPolicyId],
          tool_bindings: [{ tool_id: toolId }],
        })
      );

    expectEmbeddingsNotHeld(res);
  });

  test('creates an agent whose policies allow the embedding on one resource only', async () => {
    const scoped = await createPolicy({
      statement: [
        { effect: 'Allow', action: SEARCH_ONLY },
        {
          effect: 'Allow',
          action: ['embeddings:CreateEmbeddings'],
          resource: [`srn:project/${projectId}/embedding/agc-scoped`],
        },
      ],
    });

    const res = await admin()
      .post('/api/v1/agents')
      .send(
        agentBody({
          policy_ids: [scoped],
          tool_bindings: [{ tool_id: toolId }],
        })
      );

    expect(res.status).toBe(201);
    expect(res.body.policy_ids).toEqual([scoped]);
  });

  test('refuses an action a Deny takes back on every resource', async () => {
    const denied = await createPolicy({
      statement: [
        { effect: 'Allow', action: SEARCH_AND_EMBED },
        { effect: 'Deny', action: ['embeddings:*'], resource: ['*'] },
      ],
    });

    const res = await admin()
      .post('/api/v1/agents')
      .send(
        agentBody({
          policy_ids: [denied],
          tool_bindings: [{ tool_id: toolId }],
        })
      );

    expect(res.status).toBe(403);
    expect(res.body.error.meta).toMatchObject({
      action: 'embeddings:CreateEmbeddings',
      tool_id: toolId,
    });
  });

  test('creates an agent whose policies allow a bound tool action on no resource', async () => {
    const res = await admin()
      .post('/api/v1/agents')
      .send(
        agentBody({
          policy_ids: [searchAndEmbedPolicyId],
          tool_bindings: [{ tool_id: toolId }, { tool_id: answerToolId }],
        })
      );

    expect(res.status).toBe(201);
    expect(res.body.policy_ids).toEqual([searchAndEmbedPolicyId]);
  });

  test('creates an agent whose Deny takes back the action itself on every resource', async () => {
    const denied = await createPolicy({
      statement: [
        { effect: 'Allow', action: SEARCH_ONLY },
        { effect: 'Deny', action: ['knowledge:*'], resource: ['*'] },
      ],
    });

    const res = await admin()
      .post('/api/v1/agents')
      .send(
        agentBody({
          policy_ids: [denied],
          tool_bindings: [{ tool_id: toolId }],
        })
      );

    expect(res.status).toBe(201);
  });

  test('refuses an inline tool, naming it', async () => {
    const res = await admin()
      .post('/api/v1/agents')
      .send(
        agentBody({
          policy_ids: [searchOnlyPolicyId],
          tool_bindings: [
            {
              tool: {
                name: 'agc-inline',
                type: 'builtin',
                actions: ['search-knowledge'],
              },
            },
          ],
        })
      );

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('ACTION_NOT_HELD');
    expect(res.body.error.meta.tool_name).toBe('agc-inline');
  });

  test('leaves an agent without policy_ids unchecked', async () => {
    const res = await admin()
      .post('/api/v1/agents')
      .send(agentBody({ tool_bindings: [{ tool_id: toolId }] }));

    expect(res.status).toBe(201);
  });

  test('is 401 without a credential', async () => {
    const res = await testClient.post('/api/v1/agents').send(
      agentBody({
        policy_ids: [searchOnlyPolicyId],
        tool_bindings: [{ tool_id: toolId }],
      })
    );

    expect(res.status).toBe(401);
  });

  test('is 403 FORBIDDEN to a caller who may not create agents', async () => {
    const res = await authenticatedTestClient(noPermToken)
      .post('/api/v1/agents')
      .send(
        agentBody({
          policy_ids: [searchAndEmbedPolicyId],
          tool_bindings: [{ tool_id: toolId }],
        })
      );

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
  });
});

describe('PATCH /api/v1/agents/{agent_id}', () => {
  const createdAgentId = async (): Promise<string> => {
    const res = await admin()
      .post('/api/v1/agents')
      .send(agentBody({ tool_bindings: [{ tool_id: toolId }] }));
    expect(res.status).toBe(201);
    return res.body.id;
  };

  test('refuses policies that do not allow what a bound tool performs', async () => {
    const agentId = await createdAgentId();

    const res = await admin()
      .patch(`/api/v1/agents/${agentId}`)
      .send({ policy_ids: [searchOnlyPolicyId] });

    expectEmbeddingsNotHeld(res);
  });

  test('accepts policies allowing a bound tool action on no resource', async () => {
    const res = await admin()
      .post('/api/v1/agents')
      .send(agentBody({ tool_bindings: [{ tool_id: answerToolId }] }));
    expect(res.status).toBe(201);

    const patched = await admin()
      .patch(`/api/v1/agents/${res.body.id}`)
      .send({ policy_ids: [searchOnlyPolicyId] });

    expect(patched.status).toBe(200);
    expect(patched.body.policy_ids).toEqual([searchOnlyPolicyId]);
  });

  test('accepts policies holding the embedding too', async () => {
    const agentId = await createdAgentId();

    const res = await admin()
      .patch(`/api/v1/agents/${agentId}`)
      .send({ policy_ids: [searchAndEmbedPolicyId] });

    expect(res.status).toBe(200);
    expect(res.body.policy_ids).toEqual([searchAndEmbedPolicyId]);
  });
});

const grantTemplate = (args: {
  agentName: string;
  action: string[];
  toolActions?: string[];
}) => {
  return {
    resources: {
      SearchPolicy: {
        type: 'policy',
        properties: {
          name: `${args.agentName}-policy`,
          document: document(args.action),
        },
      },
      SearchTool: {
        type: 'tool',
        properties: {
          name: `${args.agentName}-tool`,
          type: 'builtin',
          actions: args.toolActions ?? ['search-knowledge'],
        },
      },
      Coach: {
        type: 'agent',
        properties: {
          name: args.agentName,
          ai_provider_id: providerId,
          policy_ids: [{ ref: 'SearchPolicy' }],
          tool_bindings: [{ tool_id: { ref: 'SearchTool' } }],
        },
      },
    },
  };
};

describe('POST /api/v1/formations/validate', () => {
  test('reports an agent whose declared policy does not allow the embedding', async () => {
    const res = await admin()
      .post('/api/v1/formations/validate')
      .send({
        template: grantTemplate({ agentName: name(), action: SEARCH_ONLY }),
      });

    expect(res.status).toBe(200);
    expect(res.body.valid).toBe(false);
    expect(res.body.errors).toEqual([
      {
        path: 'resources.Coach.properties.policy_ids',
        message:
          "Tool 'SearchTool' performs knowledge:SearchKnowledge, which needs embeddings:CreateEmbeddings: the agent's policy_ids allow embeddings:CreateEmbeddings on no resource.",
      },
    ]);
  });

  test('warns of a tool action the declared policy allows on no resource', async () => {
    const res = await admin()
      .post('/api/v1/formations/validate')
      .send({
        template: grantTemplate({
          agentName: name(),
          action: SEARCH_AND_EMBED,
          toolActions: ['search-knowledge', 'answer-decision'],
        }),
      });

    expect(res.status).toBe(200);
    expect(res.body.valid).toBe(true);
    expect(res.body.warnings).toEqual([
      {
        path: 'resources.Coach.properties.policy_ids',
        message:
          "Tool 'SearchTool' performs deciders:AnswerDecision, which the agent's policy_ids allow on no resource: its calls are refused until a policy allows it.",
      },
    ]);
  });

  test('warns of the action alone when neither it nor its need is allowed', async () => {
    const res = await admin()
      .post('/api/v1/formations/validate')
      .send({
        template: grantTemplate({
          agentName: name(),
          action: ['deciders:AnswerDecision'],
        }),
      });

    expect(res.status).toBe(200);
    expect(res.body.valid).toBe(true);
    expect(res.body.warnings).toEqual([
      expect.objectContaining({
        message: expect.stringContaining(
          'performs knowledge:SearchKnowledge, which the agent'
        ),
      }),
    ]);
  });

  test('accepts the agent once the policy allows the embedding', async () => {
    const res = await admin()
      .post('/api/v1/formations/validate')
      .send({
        template: grantTemplate({
          agentName: name(),
          action: SEARCH_AND_EMBED,
        }),
      });

    expect(res.status).toBe(200);
    expect(res.body.valid).toBe(true);
  });
});

describe('POST /api/v1/formations/validate — what resolves only at apply', () => {
  const withPolicyEntry = (entry: string) => {
    const { resources } = grantTemplate({
      agentName: name(),
      action: SEARCH_ONLY,
    });
    const { Coach } = resources;
    return {
      resources: {
        ...resources,
        Coach: {
          ...Coach,
          properties: { ...Coach.properties, policy_ids: [entry] },
        },
      },
    };
  };

  const withDocument = (statement: Record<string, unknown>) => {
    const { resources } = grantTemplate({
      agentName: name(),
      action: SEARCH_ONLY,
    });
    const { SearchPolicy } = resources;
    return {
      parameters: { ProjectId: { type: 'string' } },
      resources: {
        ...resources,
        SearchPolicy: {
          ...SearchPolicy,
          properties: {
            ...SearchPolicy.properties,
            document: { statement: [statement] },
          },
        },
      },
    };
  };

  const validate = (template: Record<string, unknown>) => {
    return admin().post('/api/v1/formations/validate').send({ template });
  };

  test('leaves a stored policy to the apply when no project is named', async () => {
    const res = await validate(withPolicyEntry(searchOnlyPolicyId));

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ valid: true, errors: [] });
  });

  test('leaves a document naming a literal project to the apply', async () => {
    const res = await validate(
      withDocument({
        effect: 'Allow',
        action: SEARCH_ONLY,
        resource: [`srn:project/${projectId}/memory_store/*`],
      })
    );

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ valid: true, errors: [] });
  });

  test('leaves a document holding an expression to the apply', async () => {
    const res = await validate(
      withDocument({
        effect: 'Allow',
        action: SEARCH_ONLY,
        resource: [{ sub: 'srn:project/${ProjectId}/memory_store/*' }],
      })
    );

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ valid: true, errors: [] });
  });
});

describe('POST /api/v1/formations/validate — a project-scoped credential', () => {
  const storedAgentTemplate = (policyId: string) => {
    return {
      resources: {
        Coach: {
          type: 'agent',
          properties: {
            name: name(),
            ai_provider_id: providerId,
            policy_ids: [policyId],
            tool_bindings: [{ tool_id: toolId }],
          },
        },
      },
    };
  };

  let projectKey: string;

  beforeAll(async () => {
    const key = await admin()
      .post('/api/v1/api-keys')
      .send({ name: name(), project_id: projectId });
    expect(key.status).toBe(201);
    projectKey = key.body.key;
  });

  test('reports stored policies and tools inside the key project', async () => {
    const res = await authenticatedTestClient(projectKey)
      .post('/api/v1/formations/validate')
      .send({ template: storedAgentTemplate(searchOnlyPolicyId) });

    expect(res.status).toBe(200);
    expect(res.body.valid).toBe(false);
    expect(res.body.errors).toEqual([
      expect.objectContaining({
        path: 'resources.Coach.properties.policy_ids',
        message: expect.stringContaining(
          `Tool '${toolId}' performs knowledge:SearchKnowledge, which needs embeddings:CreateEmbeddings`
        ),
      }),
    ]);
  });

  test('accepts the agent once its stored policy allows the embedding', async () => {
    const res = await authenticatedTestClient(projectKey)
      .post('/api/v1/formations/validate')
      .send({ template: storedAgentTemplate(searchAndEmbedPolicyId) });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ valid: true, errors: [] });
  });
});

describe('POST /api/v1/formations/plan', () => {
  test('reports stored policies and tools inside the named project', async () => {
    const res = await admin()
      .post('/api/v1/formations/plan')
      .send({
        project_id: projectId,
        template: {
          resources: {
            Coach: {
              type: 'agent',
              properties: {
                name: name(),
                ai_provider_id: providerId,
                policy_ids: [searchOnlyPolicyId],
                tool_bindings: [{ tool_id: toolId }],
              },
            },
          },
        },
      });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    expect(JSON.stringify(res.body.error.meta)).toContain(
      `Tool '${toolId}' performs knowledge:SearchKnowledge, which needs embeddings:CreateEmbeddings`
    );
  });
});

describe('POST /api/v1/formations', () => {
  const deploy = (template: Record<string, unknown>) => {
    return admin()
      .post('/api/v1/formations')
      .send({ project_id: projectId, name: name(), template });
  };

  test('fails an agent whose policies do not allow what a bound tool performs', async () => {
    const res = await deploy({
      resources: {
        Coach: {
          type: 'agent',
          properties: {
            name: name(),
            ai_provider_id: providerId,
            policy_ids: [searchOnlyPolicyId],
            tool_bindings: [{ tool_id: toolId }],
          },
        },
      },
    });

    expect(res.body.status).not.toBe('active');
    expect(JSON.stringify(res.body)).toContain('embeddings:CreateEmbeddings');
  });

  test('deploys an agent whose policies allow a bound tool action on no resource', async () => {
    const res = await deploy(
      grantTemplate({
        agentName: name(),
        action: SEARCH_AND_EMBED,
        toolActions: ['search-knowledge', 'answer-decision'],
      })
    );

    expect(res.status).toBe(201);
    expect(res.body.status).toBe('active');
  });

  test('deploys it once the policies allow the embedding', async () => {
    const res = await deploy(
      grantTemplate({ agentName: name(), action: SEARCH_AND_EMBED })
    );

    expect(res.status).toBe(201);
    expect(res.body.status).toBe('active');
  });
});
