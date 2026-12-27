import { NoOutputGeneratedError } from 'ai';
import { jsonReplyText } from 'src/lib/jsonReplyOutput';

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
