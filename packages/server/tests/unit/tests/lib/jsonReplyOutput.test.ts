import { APICallError, NoOutputGeneratedError } from 'ai';
import { jsonReplyText, refusesJsonSchema } from 'src/lib/jsonReplyOutput';
import { withheldVendorFault } from 'src/lib/replayRefusal';

/**
 * A provider that answers with no structured output (an empty or cut-off
 * reply) makes the SDK's `output` getter throw; no stubbed REST provider
 * reaches that, so the fallback is driven here.
 */
const resultWith = (args: { output: () => string; text: string }) => {
  return {
    get output() {
      return args.output();
    },
    text: args.text,
  };
};

describe('jsonReplyText', () => {
  test('answers the structured output when there is one', () => {
    expect(
      jsonReplyText(
        resultWith({
          output: () => {
            return '{"facts":[]}';
          },
          text: 'prose',
        })
      )
    ).toBe('{"facts":[]}');
  });

  test('answers the raw text when no output was generated', () => {
    expect(
      jsonReplyText(
        resultWith({
          output: () => {
            throw new NoOutputGeneratedError();
          },
          text: 'cut off',
        })
      )
    ).toBe('cut off');
  });

  test('rethrows any other error', () => {
    expect(() => {
      return jsonReplyText(
        resultWith({
          output: () => {
            throw new Error('boom');
          },
          text: 'text',
        })
      );
    }).toThrow('boom');
  });
});

describe('refusesJsonSchema', () => {
  const refusal = (args: { statusCode: number; message: string }) => {
    return new APICallError({
      ...args,
      url: 'https://provider.example/v1/chat/completions',
      requestBodyValues: {},
    });
  };

  test.each([
    'This response_format type is unavailable now',
    'This model does not support response format `json_schema`.',
    "Invalid parameter: 'text.format' of type 'json_schema' is not supported",
    'Structured outputs are not supported by this model',
  ])('a 400 naming the schema is a refusal of it: %s', (message) => {
    expect(refusesJsonSchema(refusal({ statusCode: 400, message }))).toBe(true);
  });

  test("a shared provider's withheld refusal is read from its cause", () => {
    const fault = withheldVendorFault({
      error: refusal({
        statusCode: 400,
        message: 'This response_format type is unavailable now',
      }),
      message: 'The shared AI provider failed to answer.',
      shared: true,
      isRetryable: false,
    });
    expect(refusesJsonSchema(fault)).toBe(true);
  });

  test.each([
    refusal({ statusCode: 400, message: 'model overloaded' }),
    refusal({ statusCode: 500, message: 'json_schema crashed' }),
    new Error('json_schema'),
  ])('any other failure is not: %s', (error) => {
    expect(refusesJsonSchema(error)).toBe(false);
  });
});
