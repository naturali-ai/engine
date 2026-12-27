import type { JSONSchema7, Output } from 'ai';
import { APICallError, NoOutputGeneratedError } from 'ai';

/**
 * The structured-output spec of a completion whose reply the engine parses as
 * JSON: the provider constrains the reply to `schema`, where a small model left
 * to the prompt's wording answers with invalid JSON. The reply stays text, so
 * the caller's own parse still checks it. A `null` schema asks for plain text,
 * for a model that refuses one ({@link completeJsonReply}).
 */
const jsonReplyOutput = (args: {
  name: string;
  schema: JSONSchema7 | null;
}): Output.Output<string, string, never> => {
  return {
    name: args.name,
    responseFormat: Promise.resolve(
      args.schema
        ? { type: 'json', name: args.name, schema: args.schema }
        : { type: 'text' }
    ),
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

const SCHEMA_REFUSAL =
  /response[_ ]?format|json[_ ]?schema|structured[_ ]?output/i;

/**
 * Whether a failed completion is the provider refusing the JSON schema itself:
 * not every model an OpenAI-compatible endpoint serves takes one, and only the
 * refusal's text says so. A shared provider's fault carries the vendor's as its
 * `cause`.
 */
export const refusesJsonSchema = (error: unknown): boolean => {
  if (!APICallError.isInstance(error)) return false;
  if (error.statusCode === 400 || error.statusCode === 422) {
    return SCHEMA_REFUSAL.test(`${error.message}\n${error.responseBody ?? ''}`);
  }
  return refusesJsonSchema(error.cause);
};

/**
 * Runs a completion under `schema`, and once more from the prompt alone when
 * the model refuses a schema: every engine-parsed completion retries here, so
 * the prompt's own wording and the caller's parse carry such a model.
 */
export const completeJsonReply = async <T>(args: {
  name: string;
  schema: JSONSchema7;
  complete: (output: Output.Output<string, string, never>) => Promise<T>;
}): Promise<T> => {
  try {
    return await args.complete(
      jsonReplyOutput({ name: args.name, schema: args.schema })
    );
  } catch (error) {
    if (!refusesJsonSchema(error)) throw error;
    return args.complete(jsonReplyOutput({ name: args.name, schema: null }));
  }
};
