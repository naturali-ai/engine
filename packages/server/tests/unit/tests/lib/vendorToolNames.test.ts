import { generateText, jsonSchema, streamText, tool } from 'ai';
import { convertArrayToReadableStream, MockLanguageModelV4 } from 'ai/test';
import { offeringVendorToolNames } from 'src/lib/vendorToolNames';

import { buildUnaliasedModel } from '../../fixtures/unaliasedModel';

/**
 * Amazon Nova v1 models fail a forced `tool_choice` naming a hyphenated tool
 * (`platform_list-agents`), while the same tool with no hyphen is called: the
 * name the vendor reads is what the test asserts.
 */

type Converse = {
  messages: { role: string; content: Record<string, unknown>[] }[];
  toolConfig?: {
    tools?: { toolSpec: { name: string } }[];
    toolChoice?: { tool?: { name: string } };
  };
};

let fetchMock: jest.SpiedFunction<typeof fetch>;

beforeEach(() => {
  fetchMock = jest.spyOn(global, 'fetch');
});

afterEach(() => {
  jest.restoreAllMocks();
});

const bedrock = (model: string) => {
  return buildUnaliasedModel({
    provider: 'bedrock',
    secretValue: 'ABSKexample',
    model,
    config: { region: 'us-east-1' },
  });
};

const answers = (content: object[], stopReason = 'tool_use'): void => {
  fetchMock.mockResolvedValueOnce(
    new Response(
      JSON.stringify({
        output: { message: { role: 'assistant', content } },
        stopReason,
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    )
  );
};

const sent = (): Converse[] => {
  return fetchMock.mock.calls.map((call) => {
    return JSON.parse(String(call[1]?.body));
  });
};

const toolNames = (body: Converse): string[] => {
  return (body.toolConfig?.tools ?? []).map((entry) => {
    return entry.toolSpec.name;
  });
};

const executed: string[] = [];

const TOOLS = {
  'platform_list-agents': tool({
    inputSchema: jsonSchema({ type: 'object', properties: {} }),
    execute: async () => {
      executed.push('platform_list-agents');
      return 'agents';
    },
  }),
  platform_list_agents: tool({
    inputSchema: jsonSchema({ type: 'object', properties: {} }),
    execute: async () => {
      executed.push('platform_list_agents');
      return 'other';
    },
  }),
};

const FORCED = { type: 'tool', toolName: 'platform_list-agents' } as const;

beforeEach(() => {
  executed.length = 0;
});

describe.each(['amazon.nova-lite-v1:0', 'us.amazon.nova-pro-v1:0'])(
  '%s',
  (model) => {
    test('is offered and forced to a name with no hyphen, and its call runs the hyphenated tool', async () => {
      answers([
        {
          toolUse: {
            toolUseId: 'tu_1',
            name: 'platform_list_agents_2',
            input: {},
          },
        },
      ]);
      answers([{ text: 'done' }], 'end_turn');
      const result = await generateText({
        model: bedrock(model),
        prompt: 'hi',
        tools: TOOLS,
        prepareStep: ({ stepNumber }) => {
          return stepNumber === 0 ? { toolChoice: FORCED } : {};
        },
        stopWhen: ({ steps }) => {
          return steps.length === 2;
        },
      });

      const [forced, next] = sent();
      // The vendor SDK sends only the forced tool.
      expect(toolNames(forced)).toEqual(['platform_list_agents_2']);
      expect(forced.toolConfig?.toolChoice).toEqual({
        tool: { name: 'platform_list_agents_2' },
      });
      expect(executed).toEqual(['platform_list-agents']);
      expect(result.steps[0].toolCalls[0].toolName).toBe(
        'platform_list-agents'
      );

      // The replayed call and its result carry the name the model was offered.
      expect(JSON.stringify(next.messages)).toContain(
        '"name":"platform_list_agents_2"'
      );
      expect(JSON.stringify(next.messages)).not.toContain('list-agents');
    });
  }
);

test.each(['us.amazon.nova-2-lite-v1:0', 'us.anthropic.claude-opus-5-6'])(
  '%s is sent the names as they are',
  async (model) => {
    answers([
      {
        toolUse: { toolUseId: 'tu_1', name: 'platform_list-agents', input: {} },
      },
    ]);
    await generateText({
      model: bedrock(model),
      prompt: 'hi',
      tools: TOOLS,
      toolChoice: model.includes('nova') ? FORCED : 'auto',
    });
    expect(toolNames(sent()[0])).toContain('platform_list-agents');
    expect(executed).toEqual(['platform_list-agents']);
  }
);

test('a streamed call is read back under the hyphenated name', async () => {
  const offered: string[] = [];
  const vendor = new MockLanguageModelV4({
    doStream: async (options) => {
      for (const entry of options.tools ?? []) offered.push(entry.name);
      return {
        stream: convertArrayToReadableStream([
          {
            type: 'tool-input-start',
            id: 'tu_1',
            toolName: 'platform_list_agents_2',
          },
          { type: 'tool-input-end', id: 'tu_1' },
          {
            type: 'tool-call',
            toolCallId: 'tu_1',
            toolName: 'platform_list_agents_2',
            input: '{}',
          },
          {
            type: 'finish',
            finishReason: { unified: 'tool-calls', raw: 'tool_use' },
            usage: {
              inputTokens: {
                total: 1,
                noCache: 1,
                cacheRead: undefined,
                cacheWrite: undefined,
              },
              outputTokens: { total: 1, text: 1, reasoning: undefined },
            },
          },
        ]),
      };
    },
  });
  const result = streamText({
    model: offeringVendorToolNames({
      model: vendor,
      vendorModel: 'amazon.nova-micro-v1:0',
    }),
    prompt: 'hi',
    tools: TOOLS,
    toolChoice: FORCED,
  });
  await result.consumeStream();
  expect(offered).toEqual(['platform_list_agents_2', 'platform_list_agents']);
  expect((await result.toolCalls)[0].toolName).toBe('platform_list-agents');
  expect(executed).toEqual(['platform_list-agents']);
});
