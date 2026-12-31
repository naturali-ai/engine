import { replaysReasoning, servesClaude } from 'src/lib/anthropicConversation';

import { buildUnaliasedModel } from '../../fixtures/unaliasedModel';

const mockGetInferenceProfile = jest.fn();

jest.mock('@aws-sdk/client-bedrock', () => {
  return {
    BedrockClient: class {
      send = (command: { input: unknown }) => {
        return mockGetInferenceProfile(command.input);
      };
    },
    GetInferenceProfileCommand: class {
      input: unknown;
      constructor(commandInput: unknown) {
        this.input = commandInput;
      }
    },
  };
});

let profiles = 0;

/** A fresh profile ARN per test: what the engine learns of one is kept. */
const profileArn = () => {
  profiles += 1;
  return `arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/p${profiles}`;
};

const servingClaude = (model: string) => {
  return {
    inferenceProfileArn: 'ignored',
    models: [
      {
        modelArn: `arn:aws:bedrock:us-east-1::foundation-model/anthropic.${model}-v1:0`,
      },
    ],
  };
};

/** The Converse bodies a built profile model sends for `calls` calls. */
const sentBodies = async (args: { arn: string; calls: number }) => {
  const model = buildUnaliasedModel({
    provider: 'bedrock',
    secretValue: JSON.stringify({ apiKey: 'bedrock-key' }),
    model: args.arn,
  });
  if (typeof model === 'string' || model.specificationVersion !== 'v4') {
    throw new Error('expected a v4 model object');
  }
  const bodies: Record<string, unknown>[] = [];
  const vendor = jest
    .spyOn(global, 'fetch')
    .mockImplementation(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response('{}', { status: 400 });
    });
  try {
    for (let call = 0; call < args.calls; call += 1) {
      await expect(
        model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
          tools: [
            {
              type: 'function',
              name: 'lookup',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
          toolChoice: { type: 'tool', toolName: 'lookup' },
        })
      ).rejects.toThrow();
    }
  } finally {
    vendor.mockRestore();
  }
  return bodies;
};

const warn = jest.spyOn(console, 'warn');

beforeEach(() => {
  mockGetInferenceProfile.mockReset();
  warn.mockReset().mockImplementation(() => {});
});

describe('a Bedrock application inference profile', () => {
  test('serving a Claude model that refuses a forcing is asked for the tool instead', async () => {
    const arn = profileArn();
    mockGetInferenceProfile.mockResolvedValue(servingClaude('claude-opus-5-6'));

    const [body] = await sentBodies({ arn, calls: 1 });

    expect(mockGetInferenceProfile).toHaveBeenCalledWith({
      inferenceProfileIdentifier: arn,
    });
    expect(JSON.stringify(body.toolConfig)).toContain('lookup');
    expect(body.toolConfig).not.toHaveProperty('toolChoice.tool');
    expect(servesClaude({ provider: 'bedrock', vendorModel: arn })).toBe(true);
    expect(replaysReasoning({ provider: 'bedrock', vendorModel: arn })).toBe(
      true
    );
  });

  test('is read once, however many calls use it', async () => {
    const arn = profileArn();
    mockGetInferenceProfile.mockResolvedValue(servingClaude('claude-opus-5-6'));

    await sentBodies({ arn, calls: 3 });
    await sentBodies({ arn, calls: 1 });

    expect(mockGetInferenceProfile).toHaveBeenCalledTimes(1);
  });

  test('that cannot be read keeps the turn going as before, warns about the permission, and is read again later', async () => {
    const arn = profileArn();
    mockGetInferenceProfile.mockRejectedValue(
      Object.assign(new Error('not authorized'), {
        name: 'AccessDeniedException',
      })
    );

    const bodies = await sentBodies({ arn, calls: 2 });

    expect(bodies).toHaveLength(2);
    expect(bodies[0].toolConfig).toHaveProperty('toolChoice.tool');
    expect(servesClaude({ provider: 'bedrock', vendorModel: arn })).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('bedrock:GetInferenceProfile'),
      expect.anything()
    );
    expect(mockGetInferenceProfile).toHaveBeenCalledTimes(1);

    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now + 10 * 60_000);
    try {
      mockGetInferenceProfile.mockResolvedValue(
        servingClaude('claude-opus-5-6')
      );
      const [later] = await sentBodies({ arn, calls: 1 });
      expect(later.toolConfig).not.toHaveProperty('toolChoice.tool');
    } finally {
      clock.mockRestore();
    }
    expect(mockGetInferenceProfile).toHaveBeenCalledTimes(2);
  });

  test('serving another vendor keeps its own rules', async () => {
    const arn = profileArn();
    mockGetInferenceProfile.mockResolvedValue({
      models: [
        {
          modelArn:
            'arn:aws:bedrock:us-east-1::foundation-model/amazon.nova-pro-v1:0',
        },
      ],
    });

    const [body] = await sentBodies({ arn, calls: 1 });

    expect(body.toolConfig).toHaveProperty('toolChoice.tool');
    expect(servesClaude({ provider: 'bedrock', vendorModel: arn })).toBe(false);
  });

  test('naming no foundation model is served as before and warned about', async () => {
    const arn = profileArn();
    mockGetInferenceProfile.mockResolvedValue({ models: [] });

    const [body] = await sentBodies({ arn, calls: 1 });

    expect(body.toolConfig).toHaveProperty('toolChoice.tool');
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(arn),
      expect.anything()
    );
  });

  test('a streamed call reads the profile first too', async () => {
    const arn = profileArn();
    mockGetInferenceProfile.mockResolvedValue(servingClaude('claude-opus-5-6'));
    const model = buildUnaliasedModel({
      provider: 'bedrock',
      secretValue: JSON.stringify({ apiKey: 'bedrock-key' }),
      model: arn,
    });
    if (typeof model === 'string' || model.specificationVersion !== 'v4') {
      throw new Error('expected a v4 model object');
    }
    const vendor = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 400 }));
    try {
      await expect(
        model.doStream({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        })
      ).rejects.toThrow();
    } finally {
      vendor.mockRestore();
    }

    expect(mockGetInferenceProfile).toHaveBeenCalledWith({
      inferenceProfileIdentifier: arn,
    });
  });

  test('a model id that is no profile ARN is never looked up', async () => {
    await sentBodies({ arn: 'us.anthropic.claude-opus-5-6', calls: 1 });

    expect(mockGetInferenceProfile).not.toHaveBeenCalled();
  });
});
