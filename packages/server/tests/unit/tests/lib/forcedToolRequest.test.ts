import { createAmazonBedrock } from '@ai-sdk/amazon-bedrock';
import { createAnthropic } from '@ai-sdk/anthropic';
import {
  anthropicModelCatalog,
  getModelCapabilities,
} from '@ai-sdk/anthropic/internal';
import {
  generateText,
  jsonSchema,
  type LanguageModel,
  streamText,
  tool,
} from 'ai';

import { buildUnaliasedModel } from '../../fixtures/unaliasedModel';

/**
 * A forced tool on a model whose vendor refuses the forcing, read on the
 * request that leaves for the vendor: nothing else shows what the model is
 * asked.
 */

type Provider = 'anthropic' | 'bedrock';
type NamedTool = { type: 'tool'; toolName: 'lookup' };
type Forcing = 'required' | NamedTool;
type Body = {
  messages: { role: string; content: Record<string, unknown>[] }[];
  tools?: unknown;
  system?: unknown;
  tool_choice?: { type: string };
  toolConfig?: { toolChoice?: Record<string, unknown>; tools?: unknown };
  additionalModelRequestFields?: { tool_choice?: { type: string } };
};

const LOOKUP: NamedTool = { type: 'tool', toolName: 'lookup' };
const ASKS_LOOKUP =
  'Before answering, call the `lookup` tool. This step requires that call: an answer without it is rejected.';
const ASKS_ANY =
  'Before answering, call one of the available tools. This step requires a tool call: an answer without one is rejected.';

let fetchMock: jest.SpiedFunction<typeof fetch>;

beforeEach(() => {
  fetchMock = jest.spyOn(global, 'fetch');
});

afterEach(() => {
  jest.restoreAllMocks();
});

// The models `docs/modules/agents.md` and the OpenAPI name.
const REFUSING = [
  'claude-fable-5-1',
  'claude-fable-5-2',
  'claude-opus-5-5',
  'claude-opus-5-6',
  'claude-sonnet-5-5',
  'claude-sonnet-5-6',
];

const vendorId = (provider: Provider, model: string): string => {
  return provider === 'bedrock' ? `us.anthropic.${model}` : model;
};

const built = (provider: Provider, model: string): LanguageModel => {
  return buildUnaliasedModel({
    provider,
    secretValue: provider === 'bedrock' ? 'ABSKexample' : 'sk-ant-test',
    model: vendorId(provider, model),
    ...(provider === 'bedrock' ? { config: { region: 'us-east-1' } } : {}),
  });
};

/** The vendor SDK's own model, with nothing of the engine around it. */
const bare = (provider: Provider, model: string): LanguageModel => {
  return provider === 'bedrock'
    ? createAmazonBedrock({ apiKey: 'ABSKexample', region: 'us-east-1' })(
        vendorId(provider, model)
      )
    : createAnthropic({ apiKey: 'sk-ant-test' })(model);
};

const answers = (provider: Provider, blocks: object[]): void => {
  const body =
    provider === 'bedrock'
      ? {
          output: { message: { role: 'assistant', content: blocks } },
          stopReason: 'tool_use',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        }
      : {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: 'claude',
          stop_reason: 'tool_use',
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
          content: blocks,
        };
  fetchMock.mockResolvedValueOnce(
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  );
};

const CALL = {
  anthropic: { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: {} },
  bedrock: { toolUse: { toolUseId: 'toolu_1', name: 'lookup', input: {} } },
};
const TEXT = {
  anthropic: { type: 'text', text: 'done' },
  bedrock: { text: 'done' },
};
const THINKING = {
  anthropic: { type: 'thinking', thinking: 'hm', signature: 'sig_forced' },
  bedrock: {
    reasoningContent: {
      reasoningText: { text: 'hm', signature: 'sig_forced' },
    },
  },
};

const sentBodies = (): Body[] => {
  return fetchMock.mock.calls.map((call) => {
    return JSON.parse(String(call[1]?.body));
  });
};

const TOOLS = {
  lookup: tool({
    inputSchema: jsonSchema({ type: 'object', properties: {} }),
    execute: async () => {
      return 'found';
    },
  }),
  other: tool({
    inputSchema: jsonSchema({ type: 'object', properties: {} }),
    execute: async () => {
      return 'other';
    },
  }),
};

/** The body of one call under `toolChoice`, answered with a call to `lookup`. */
const oneCall = async (args: {
  provider: Provider;
  model: LanguageModel;
  toolChoice: Forcing;
  reasoning?: 'none' | 'high';
}): Promise<Body> => {
  answers(args.provider, [CALL[args.provider]]);
  await generateText({
    model: args.model,
    prompt: 'hi',
    tools: TOOLS,
    toolChoice: args.toolChoice,
    ...(args.reasoning ? { reasoning: args.reasoning } : {}),
  });
  const body = sentBodies().at(-1);
  if (!body) throw new Error('No request left for the vendor.');
  return body;
};

const lastText = (body: Body): unknown => {
  return body.messages.at(-1)?.content.at(-1)?.text;
};

const forces = (body: Body): boolean => {
  const choice = (
    body.tool_choice ?? body.additionalModelRequestFields?.tool_choice
  )?.type;
  const converse = body.toolConfig?.toolChoice ?? {};
  return (
    choice === 'any' ||
    choice === 'tool' ||
    'any' in converse ||
    'tool' in converse
  );
};

test('the documented models are the ones the SDK says refuse forcing', () => {
  const refusing = Object.keys(anthropicModelCatalog).filter((model) => {
    return getModelCapabilities(model).rejectsForcedToolUse;
  });
  expect(refusing.sort()).toEqual(REFUSING);
});

const PROVIDERS: Provider[] = ['anthropic', 'bedrock'];

describe.each(PROVIDERS)('a refused forced tool on %s', (provider) => {
  test.each(REFUSING)('%s is asked for the named tool, last', async (model) => {
    const body = await oneCall({
      provider,
      model: built(provider, model),
      toolChoice: LOOKUP,
    });
    expect(body.messages.at(-1)?.role).toBe('user');
    expect(lastText(body)).toBe(ASKS_LOOKUP);
    expect(forces(body)).toBe(false);
  });

  test('`required` asks for one of the available tools', async () => {
    const body = await oneCall({
      provider,
      model: built(provider, 'claude-opus-5-6'),
      toolChoice: 'required',
    });
    expect(lastText(body)).toBe(ASKS_ANY);
  });

  test('only the forced step asks, and the rest of the request is unchanged', async () => {
    answers(provider, [CALL[provider]]);
    answers(provider, [CALL[provider]]);
    answers(provider, [TEXT[provider]]);
    const cached = {
      anthropic: { cacheControl: { type: 'ephemeral' as const } },
      bedrock: { cachePoint: { type: 'default' as const } },
    };
    const result = await generateText({
      model: built(provider, 'claude-opus-5-6'),
      instructions: {
        role: 'system',
        content: 'Answer in one short sentence.',
        providerOptions: cached,
      },
      messages: [{ role: 'user', content: 'hi', providerOptions: cached }],
      tools: TOOLS,
      prepareStep: ({ stepNumber }) => {
        return stepNumber === 1 ? { toolChoice: LOOKUP } : {};
      },
      stopWhen: ({ steps }) => {
        return steps.length === 3;
      },
    });

    const [before, forced, after] = sentBodies();
    expect(lastText(forced)).toBe(ASKS_LOOKUP);
    expect(JSON.stringify([before, after])).not.toContain('Before answering');
    expect(JSON.stringify(result.responseMessages)).not.toContain(
      'Before answering'
    );

    // The request follows the step's tool results, in the same user turn.
    expect(forced.messages).toHaveLength(3);
    expect(forced.messages[2].content).toHaveLength(2);

    // The prefix the earlier step cached, tools included, is what is sent.
    const prefix = (body: Body, messages: number) => {
      return JSON.stringify([
        body.tools ?? body.toolConfig?.tools,
        body.system,
        body.messages.slice(0, messages),
      ]);
    };
    expect(prefix(forced, 1)).toBe(prefix(before, 1));
    expect(prefix(after, 2)).toBe(prefix(forced, 2));
  });

  // The vendor refuses a thinking block whose preceding messages changed, and
  // the step after the forced one no longer carries the request.
  test('thinking of the forced step is not replayed, and no other is dropped', async () => {
    const earlier = JSON.parse(
      JSON.stringify(THINKING[provider]).replace('sig_forced', 'sig_earlier')
    );
    answers(provider, [earlier, CALL[provider]]);
    answers(provider, [THINKING[provider], CALL[provider]]);
    answers(provider, [TEXT[provider]]);
    const result = await generateText({
      model: built(provider, 'claude-fable-5-2'),
      prompt: 'hi',
      tools: TOOLS,
      prepareStep: ({ stepNumber }) => {
        return stepNumber === 1 ? { toolChoice: LOOKUP } : {};
      },
      stopWhen: ({ steps }) => {
        return steps.length === 3;
      },
    });

    const after = JSON.stringify(sentBodies()[2].messages);
    expect(after).toContain('sig_earlier');
    expect(after).not.toContain('sig_forced');
    expect(result.steps[1].reasoningText).toBe('hm');
  });

  test('an answer without the call fails, with no second request', async () => {
    answers(provider, [TEXT[provider]]);
    await expect(
      generateText({
        model: built(provider, 'claude-opus-5-6'),
        prompt: 'hi',
        tools: TOOLS,
        toolChoice: LOOKUP,
      })
    ).rejects.toThrow(
      "Model response did not contain a call to the required tool 'lookup'."
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  /**
   * Anthropic's SDK downgrade decides which calls are asked, on both providers:
   * Bedrock refuses what Anthropic does, and its SDK keeps budget thinking
   * forced.
   */
  test.each([
    ...Object.keys(anthropicModelCatalog),
    'claude-opus-5-6-20261201',
    'claude-opus-9',
    'claude-2.1',
  ])('%s is asked exactly where Anthropic drops the forcing', async (model) => {
    for (const toolChoice of [LOOKUP, 'required' as const]) {
      for (const reasoning of [undefined, 'none' as const, 'high' as const]) {
        const call = { provider, toolChoice, reasoning };
        const anthropic = await oneCall({
          ...call,
          provider: 'anthropic',
          model: bare('anthropic', model),
        });
        const sdk = await oneCall({ ...call, model: bare(provider, model) });
        const engine = await oneCall({
          ...call,
          model: built(provider, model),
        });
        if (forces(anthropic)) {
          expect(engine).toEqual(sdk);
        } else {
          expect(lastText(engine)).toMatch(/^Before answering, call /);
          expect(forces(engine)).toBe(false);
        }
      }
    }
  });
});

// Outside the refusing models, thinking is bound to nothing, and the vendor
// requires it back while a tool call is open.
test.each(PROVIDERS)(
  'a model refusing only under reasoning keeps its thinking on %s',
  async (provider) => {
    answers(provider, [THINKING[provider], CALL[provider]]);
    answers(provider, [TEXT[provider]]);
    await generateText({
      model: built(provider, 'claude-haiku-4-5'),
      prompt: 'hi',
      reasoning: 'high',
      tools: TOOLS,
      prepareStep: ({ stepNumber }) => {
        return stepNumber === 0 ? { toolChoice: LOOKUP } : {};
      },
      stopWhen: ({ steps }) => {
        return steps.length === 2;
      },
    });
    const [forced, after] = sentBodies();
    expect(lastText(forced)).toBe(ASKS_LOOKUP);
    expect(forces(forced)).toBe(false);
    expect(JSON.stringify(after.messages)).toContain('sig_forced');
  }
);

test('a model other than Claude on bedrock is forced under reasoning', async () => {
  const model = 'amazon.nova-pro-v1:0';
  const call = { provider: 'bedrock' as const, toolChoice: LOOKUP };
  const sdk = await oneCall({
    ...call,
    reasoning: 'high',
    model: createAmazonBedrock({ apiKey: 'ABSKexample', region: 'us-east-1' })(
      model
    ),
  });
  const engine = await oneCall({
    ...call,
    reasoning: 'high',
    model: buildUnaliasedModel({
      provider: 'bedrock',
      secretValue: 'ABSKexample',
      model,
      config: { region: 'us-east-1' },
    }),
  });
  expect(forces(engine)).toBe(true);
  expect(engine).toEqual(sdk);
});

test('a streamed forced step asks, and its thinking is not replayed', async () => {
  const events = (blocks: { type: string }[]): Response => {
    const frames = [
      {
        type: 'message_start',
        message: {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: 'claude',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      },
      ...blocks,
      {
        type: 'message_delta',
        delta: { stop_reason: 'tool_use', stop_sequence: null },
        usage: { output_tokens: 1 },
      },
      { type: 'message_stop' },
    ];
    return new Response(
      frames
        .map((frame) => {
          return `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`;
        })
        .join(''),
      { status: 200, headers: { 'content-type': 'text/event-stream' } }
    );
  };
  const block = (index: number, start: object, ...deltas: object[]) => {
    return [
      { type: 'content_block_start', index, content_block: start },
      ...deltas.map((delta) => {
        return { type: 'content_block_delta', index, delta };
      }),
      { type: 'content_block_stop', index },
    ];
  };
  fetchMock
    .mockResolvedValueOnce(
      events([
        ...block(
          0,
          { type: 'thinking', thinking: '', signature: '' },
          { type: 'thinking_delta', thinking: 'hm' },
          { type: 'signature_delta', signature: 'sig_forced' }
        ),
        ...block(1, CALL.anthropic, {
          type: 'input_json_delta',
          partial_json: '{}',
        }),
      ])
    )
    .mockResolvedValueOnce(
      events(
        block(
          0,
          { type: 'text', text: '' },
          { type: 'text_delta', text: 'done' }
        )
      )
    );
  const result = streamText({
    model: built('anthropic', 'claude-opus-5-6'),
    prompt: 'hi',
    tools: TOOLS,
    prepareStep: ({ stepNumber }) => {
      return stepNumber === 0 ? { toolChoice: LOOKUP } : {};
    },
    stopWhen: ({ steps }) => {
      return steps.length === 2;
    },
  });
  expect(await result.text).toBe('done');
  expect((await result.steps)[0].reasoningText).toBe('hm');
  const [forced, after] = sentBodies();
  expect(lastText(forced)).toBe(ASKS_LOOKUP);
  expect(JSON.stringify(after.messages)).not.toContain('sig_forced');
  expect(JSON.stringify(after.messages)).not.toContain('Before answering');
});
