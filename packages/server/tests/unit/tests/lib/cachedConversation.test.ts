import type { ModelMessage } from 'ai';
import { generateText, streamText } from 'ai';
import {
  collectSystemInstructions,
  withoutSystemMessages,
} from 'src/lib/modelMessages';
import {
  buildStepCacheBreakpoint,
  withPromptCacheBreakpoint,
} from 'src/lib/promptCaching';
import { notingTurnContext } from 'src/lib/turnContextPlacement';
import {
  ENGINE_OPTIONS,
  replayStoredTurn,
  splitVendorOptions,
} from 'src/lib/vendorOptions';

import { buildUnaliasedModel } from '../../fixtures/unaliasedModel';

/**
 * What a caching session's next turn puts on the wire, by provider. Asserted on
 * the request body: the provider is the party that refuses a replay or misses
 * its cache, and no engine surface shows either.
 */
let fetchMock: jest.SpiedFunction<typeof fetch>;

const CACHING = { enabled: true };
const SIGNATURE = 'c2lnbmF0dXJl';

const json = (body: unknown): Response => {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
};

const converseAnswer = () => {
  return json({
    output: {
      message: {
        role: 'assistant',
        content: [
          {
            reasoningContent: {
              reasoningText: { text: '', signature: SIGNATURE },
            },
          },
          { text: 'answer' },
        ],
      },
    },
    stopReason: 'end_turn',
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  });
};

const messagesStream = () => {
  const events = [
    {
      type: 'message_start',
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-5-5',
        content: [],
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    },
    {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'thinking', thinking: '', signature: '' },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'signature_delta', signature: SIGNATURE },
    },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'content_block_start',
      index: 1,
      content_block: { type: 'text', text: '' },
    },
    {
      type: 'content_block_delta',
      index: 1,
      delta: { type: 'text_delta', text: 'answer' },
    },
    { type: 'content_block_stop', index: 1 },
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 1 },
    },
    { type: 'message_stop' },
  ];
  return new Response(
    events
      .map((event) => {
        return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
      })
      .join(''),
    { status: 200, headers: { 'content-type': 'text/event-stream' } }
  );
};

const bedrock = (model: string) => {
  return buildUnaliasedModel({
    provider: 'bedrock',
    secretValue: 'ABSKexample',
    model,
    config: { region: 'us-east-1' },
  });
};

const anthropic = (model: string) => {
  return buildUnaliasedModel({
    provider: 'anthropic',
    secretValue: 'sk-ant-stub',
    model,
  });
};

type Prompt = Parameters<typeof withPromptCacheBreakpoint>[0]['messages'];

const callArgs = (args: {
  model: ReturnType<typeof bedrock>;
  prompt: Prompt;
}) => {
  const marked = withPromptCacheBreakpoint({
    promptCaching: CACHING,
    leadsWithInstructions: true,
    messages: args.prompt,
  });
  return {
    model: args.model,
    instructions: collectSystemInstructions(marked),
    messages: withoutSystemMessages(marked) as ModelMessage[],
    maxRetries: 0,
    prepareStep: ({ messages }: { messages: ModelMessage[] }) => {
      return { messages: buildStepCacheBreakpoint(CACHING)?.(messages) };
    },
  };
};

const lastBody = (): string => {
  return String(fetchMock.mock.calls.at(-1)?.[1]?.body);
};

const SYSTEM = { role: 'system', content: 'Be terse.' };
const FIRST = { role: 'user', content: 'first' };
const NEXT = { role: 'user', content: 'next' };

/** The turn's messages as a conversation stores them and replays them. */
const stored = (messages: unknown[]): Prompt => {
  return replayStoredTurn({
    ...splitVendorOptions({ messages }),
    reasoning: 'offered',
  }) as Prompt;
};

const answerOn = async (args: {
  model: ReturnType<typeof bedrock>;
  question: Prompt[number];
}): Promise<Prompt> => {
  const result = await generateText(
    callArgs({ model: args.model, prompt: [SYSTEM, args.question] })
  );
  return stored(result.responseMessages);
};

beforeEach(() => {
  fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async () => {
    return converseAnswer();
  });
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('a finished turn on Bedrock', () => {
  const SONNET = 'us.anthropic.claude-sonnet-5-5';

  test('its reasoning is sent again under the prompt it was issued under', async () => {
    const turn = await answerOn({ model: bedrock(SONNET), question: FIRST });

    await generateText(
      callArgs({
        model: bedrock(SONNET),
        prompt: [SYSTEM, FIRST, ...turn, NEXT],
      })
    );

    expect(lastBody()).toContain(SIGNATURE);
    expect(lastBody()).not.toContain(ENGINE_OPTIONS);
  });

  test.each([
    ['another system prompt', SONNET, 'Be polite.', FIRST],
    ['another history', SONNET, 'Be terse.', { ...FIRST, content: 'other' }],
    ['another model', 'us.anthropic.claude-opus-5-5', 'Be terse.', FIRST],
    ['another vendor', 'amazon.nova-pro-v1:0', 'Be terse.', FIRST],
  ])(
    'its reasoning is left out under %s',
    async (_name, model, content, question) => {
      const turn = await answerOn({ model: bedrock(SONNET), question: FIRST });

      await generateText(
        callArgs({
          model: bedrock(model),
          prompt: [{ role: 'system', content }, question, ...turn, NEXT],
        })
      );

      expect(lastBody()).toContain('answer');
      expect(lastBody()).not.toContain(SIGNATURE);
    }
  );

  test('a changed context stays in the system prompt, which Converse accepts', async () => {
    const noted = notingTurnContext({
      promptCaching: CACHING,
      context: [{ role: 'system', content: 'case' }],
      input: [FIRST],
    });

    await generateText(
      callArgs({
        model: bedrock(SONNET),
        prompt: [SYSTEM, ...noted.context, ...noted.input],
      })
    );

    const body = JSON.parse(lastBody());
    expect(JSON.stringify(body.system)).toContain('case');
    expect(body.messages).toHaveLength(1);
  });
});

describe('a finished turn on Anthropic', () => {
  const SONNET = 'claude-sonnet-5-5';

  const streamed = async (prompt: Prompt): Promise<unknown[]> => {
    const result = streamText(callArgs({ model: anthropic(SONNET), prompt }));
    await result.consumeStream();
    return result.responseMessages;
  };

  beforeEach(() => {
    fetchMock.mockImplementation(async () => {
      return messagesStream();
    });
  });

  test('a streamed turn has its reasoning sent again', async () => {
    const turn = stored(await streamed([SYSTEM, FIRST]));

    await streamed([SYSTEM, FIRST, ...turn, NEXT]);

    expect(lastBody()).toContain(SIGNATURE);
  });

  const linkedImage = {
    type: 'file',
    mediaType: 'image/png',
    data: { type: 'url', url: new URL('https://example.com/a.png') },
  };

  test.each([
    ['the person sent', [{ role: 'user', content: [linkedImage] }]],
    [
      'a tool returned',
      [
        FIRST,
        {
          role: 'assistant',
          content: [
            {
              type: 'tool-call',
              toolCallId: 't1',
              toolName: 'draw',
              input: {},
            },
          ],
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 't1',
              toolName: 'draw',
              output: { type: 'content', value: [linkedImage] },
            },
          ],
        },
      ],
    ],
  ])(
    'reasoning issued over a linked file %s is left out: its bytes may change',
    async (_name, question) => {
      const turn = stored(await streamed([SYSTEM, ...question]));

      await streamed([SYSTEM, ...question, ...turn, NEXT]);

      expect(lastBody()).toContain('https://example.com/a.png');
      expect(lastBody()).toContain('answer');
      expect(lastBody()).not.toContain(SIGNATURE);
    }
  );

  test('a long turn before this one leaves its question a mark within four', async () => {
    const steps = Array.from({ length: 12 }, (_, index) => {
      const toolCallId = `toolu_${index}`;
      return [
        {
          role: 'assistant',
          content: [
            { type: 'tool-call', toolCallId, toolName: 'look', input: {} },
          ],
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId,
              toolName: 'look',
              output: { type: 'text', value: 'found' },
            },
          ],
        },
      ];
    }).flat();
    const noted = notingTurnContext({
      promptCaching: CACHING,
      context: [{ role: 'system', content: 'case' }],
      input: [FIRST, ...steps, { role: 'assistant', content: 'done' }, NEXT],
    });

    await streamed([SYSTEM, ...noted.context, ...noted.input]);

    const body = JSON.parse(lastBody());
    const marked = [...body.system, ...body.messages].filter((entry) => {
      return JSON.stringify(entry).includes('"cache_control"');
    });
    expect(
      marked.map((entry) => {
        return JSON.stringify(entry).match(/Be terse\.|first|next/)?.[0];
      })
    ).toEqual(['Be terse.', 'first', 'next']);
    expect(body.messages.at(-1).role).toBe('system');
  });
});
