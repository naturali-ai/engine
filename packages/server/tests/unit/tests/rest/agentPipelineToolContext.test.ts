import {
  type AgentToolTurn,
  startAgentToolTurn,
} from '../../fixtures/agentToolTurn';

// A pipeline an agent calls is a call of the turn, so its presets and its steps
// resolve `{{context:}}` from the turn's `tool_context`.

describe("a pipeline an agent calls carries the turn's tool_context", () => {
  let turn: AgentToolTurn;

  beforeAll(async () => {
    turn = await startAgentToolTurn({ prefix: 'pipecontext' });
  });

  afterAll(async () => {
    await turn.close();
  });

  const callThroughAgent = async (args: {
    tool: { id: string; name: string };
    toolContext?: Record<string, string>;
  }) => {
    const agentId = await turn.createAgent({
      tool_bindings: [{ tool_id: args.tool.id }],
    });
    const { results } = await turn.generate({
      agentId,
      calls: [{ name: args.tool.name, args: {} }],
      ...(args.toolContext ? { body: { tool_context: args.toolContext } } : {}),
    });
    return results[0];
  };

  const presetPipeline = () => {
    return turn.createTool({
      type: 'pipeline',
      execute: undefined,
      parameters: {
        type: 'object',
        properties: { tenant: { type: 'string' } },
      },
      preset_parameters: { tenant: '{{context:tenant}}' },
      pipeline: { steps: [], output: { tenant: { var: 'input.tenant' } } },
    });
  };

  test('its preset resolves from the turn', async () => {
    const result = await callThroughAgent({
      tool: await presetPipeline(),
      toolContext: { tenant: 'acme' },
    });

    expect(result).toEqual({ tenant: 'acme' });
  });

  test('its step resolves its header from the turn', async () => {
    const step = await turn.createTool({
      execute: {
        url: `${turn.target.baseUrl}/pipecontext-step`,
        method: 'POST',
        headers: { 'X-Tenant': '{{context:tenant}}' },
      },
    });
    const pipeline = await turn.createTool({
      type: 'pipeline',
      execute: undefined,
      parameters: { type: 'object', properties: {} },
      pipeline: { steps: [{ id: 'send', tool_id: step.id, input: {} }] },
    });

    await callThroughAgent({ tool: pipeline, toolContext: { tenant: 'acme' } });

    const [sent] = turn.target.requestsAt('/pipecontext-step');
    expect(sent?.headers['x-tenant']).toBe('acme');
  });

  test('a turn without the key is refused, naming it', async () => {
    const result = await callThroughAgent({ tool: await presetPipeline() });

    expect(JSON.stringify(result)).toContain('{{context:tenant}}');
  });
});
