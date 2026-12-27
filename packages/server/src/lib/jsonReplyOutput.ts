import type { JSONSchema7, Output } from 'ai';
import { NoOutputGeneratedError } from 'ai';

/**
 * The structured-output spec of a completion whose reply the engine parses as
 * JSON: the provider constrains the reply to `schema`, where a small model left
 * to the prompt's wording answers with invalid JSON. The reply stays text, so
 * the caller's own parse still checks it.
 */
export const jsonReplyOutput = (args: {
  name: string;
  schema: JSONSchema7;
}): Output.Output<string, string, never> => {
  return {
    name: args.name,
    responseFormat: Promise.resolve({
      type: 'json',
      name: args.name,
      schema: args.schema,
    }),
    parseCompleteOutput: ({ text }) => {
      return Promise.resolve(text);
    },
    // Only streamText calls these two; every engine-parsed completion uses
    // generateText.
    parsePartialOutput: /* istanbul ignore next */ ({ text }) => {
      return Promise.resolve({ partial: text });
    },
    createElementStreamTransform: /* istanbul ignore next */ () => {
      return undefined;
    },
  };
};

/**
 * The reply to parse: the provider's structured answer, else whatever text came
 * back, so an empty or cut-off reply fails the caller's parse like prose does.
 */
export const jsonReplyText = (result: {
  output: string;
  text: string;
}): string => {
  try {
    return result.output;
  } catch (error) {
    if (NoOutputGeneratedError.isInstance(error)) return result.text;
    throw error;
  }
};
