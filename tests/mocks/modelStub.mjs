// The deterministic model backend of the smoke and tutorials stacks: the part
// of Ollama's OpenAI-compatible API the server calls, answered by the rules in
// modelStubRules.mjs. It fails closed: a path, model, field or schema it does
// not know is an explicit 4xx/501, never a made-up 200.
import { createServer } from 'node:http';

import { featureHashEmbedding } from '../../packages/server/tests/eval/knowledge/featureHashEmbedding.ts';
import {
  readBody,
  sendChatCompletion,
  sendJson,
} from './chatCompletionWire.mjs';
import { decideAnswer, RefusedRequestError } from './modelStubRules.mjs';
import { UnsupportedSchemaError } from './schemaValue.mjs';
import { forcedToolName, offeredFunctions, toolCall } from './toolCalls.mjs';

const CHAT_MODEL = 'qwen2.5:0.5b';
const EMBEDDING_MODEL = 'qwen3-embedding:0.6b';
/** The width `qwen3-embedding:0.6b` answers when none is asked. */
const EMBEDDING_DIMENSIONS = 1024;

const CHAT_FIELDS = new Set([
  'frequency_penalty',
  'max_completion_tokens',
  'max_tokens',
  'messages',
  'model',
  'parallel_tool_calls',
  'presence_penalty',
  'reasoning_effort',
  'response_format',
  'seed',
  'stream',
  'stream_options',
  'temperature',
  'tool_choice',
  'tools',
  'top_p',
  'user',
]);
const EMBEDDING_FIELDS = new Set([
  'dimensions',
  'encoding_format',
  'input',
  'model',
  'user',
]);

const ROLES = new Set(['system', 'developer', 'user', 'assistant', 'tool']);

const CHARS_PER_TOKEN = 4;
/** What a chat template adds around each message. */
const TOKENS_PER_MESSAGE = 4;

const refuse = (status, message) => {
  return new RefusedRequestError({ status, message });
};

const tokensOf = (value) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return Math.ceil(text.length / CHARS_PER_TOKEN);
};

const parseJson = (raw) => {
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw refuse(400, 'the request body is not JSON');
  }
};

const assertServed = ({ body, model, fields }) => {
  if (body.model !== model) {
    throw refuse(404, `model "${body.model}" is not served here (${model} is)`);
  }
  const unknown = Object.keys(body).find((field) => {
    return !fields.has(field);
  });
  if (unknown) {
    throw refuse(501, `the request field "${unknown}" is not supported`);
  }
};

const assertMessages = (messages) => {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw refuse(400, '"messages" must be a non-empty array');
  }
  const unknownRole = messages.find(({ role }) => {
    return !ROLES.has(role);
  });
  if (unknownRole) {
    throw refuse(400, `the message role "${unknownRole.role}" is not known`);
  }
  const part = messages
    .flatMap(({ content }) => {
      return Array.isArray(content) ? content : [];
    })
    .find(({ type }) => {
      return type !== 'text';
    });
  if (part) {
    throw refuse(501, `the content part "${part.type}" is not supported`);
  }
};

const isObjectSchema = (parameters) => {
  return (
    typeof parameters === 'object' &&
    parameters !== null &&
    !Array.isArray(parameters) &&
    (parameters.type ?? 'object') === 'object'
  );
};

const assertTools = (tools) => {
  const malformed = (tools ?? []).find(({ function: fn }) => {
    return fn?.parameters !== undefined && !isObjectSchema(fn.parameters);
  });
  if (malformed) {
    throw refuse(
      400,
      `the tool "${malformed.function.name}" has parameters that are not an object schema`
    );
  }
};

/** `content` cut to the caller's `max_tokens`, with the finish reason. */
const finishText = ({ body, content }) => {
  const limit = body.max_completion_tokens ?? body.max_tokens ?? Infinity;
  const message = { content: content.slice(0, limit * CHARS_PER_TOKEN) };
  const cut = message.content.length < content.length;
  return { message, finishReason: cut ? 'length' : 'stop' };
};

const usageOf = ({ body, message }) => {
  const prompt =
    tokensOf(
      body.messages.map(({ content, tool_calls: calls }) => {
        return [content, calls];
      })
    ) +
    body.messages.length * TOKENS_PER_MESSAGE +
    (body.tools ? tokensOf(body.tools) : 0);
  const completion = Math.max(
    tokensOf(
      message.tool_calls?.map((call) => {
        return call.function;
      }) ?? message.content
    ),
    1
  );
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
  };
};

const describeChoice = (body) => {
  return forcedToolName(body.tool_choice) ?? body.tool_choice ?? 'unset';
};

const describeChat = ({ body, decision }) => {
  const offered = offeredFunctions(body).map(({ name }) => {
    return name;
  });
  const calls = decision.calls?.map(({ name, input }) => {
    return `${name}(${JSON.stringify(input)})`;
  });
  return (
    `stream=${body.stream === true} tool_choice=${describeChoice(body)} ` +
    `offered=[${offered.join(', ')}] rule=${decision.rule} → ` +
    `${calls ? calls.join(', ') : JSON.stringify(decision.content.slice(0, 80))}`
  );
};

const answerChat = ({ res, raw }) => {
  const body = parseJson(raw);
  assertServed({ body, model: CHAT_MODEL, fields: CHAT_FIELDS });
  assertMessages(body.messages);
  assertTools(body.tools);
  const decision = decideAnswer({ body });
  const { message, finishReason } = decision.calls
    ? {
        message: { tool_calls: decision.calls.map(toolCall) },
        finishReason: 'tool_calls',
      }
    : finishText({ body, content: decision.content });
  sendChatCompletion({
    res,
    body,
    message,
    finishReason,
    usage: usageOf({ body, message }),
  });
  return describeChat({ body, decision });
};

const readInputs = (input) => {
  const inputs = Array.isArray(input) ? input : [input];
  const areTexts = inputs.every((text) => {
    return typeof text === 'string';
  });
  if (inputs.length === 0 || !areTexts) {
    throw refuse(400, '"input" must be a string or a non-empty string array');
  }
  return inputs;
};

const answerEmbeddings = ({ res, raw }) => {
  const body = parseJson(raw);
  assertServed({ body, model: EMBEDDING_MODEL, fields: EMBEDDING_FIELDS });
  if ((body.encoding_format ?? 'float') !== 'float') {
    throw refuse(
      501,
      `encoding_format "${body.encoding_format}" is not supported`
    );
  }
  const inputs = readInputs(body.input);
  const dimensions = body.dimensions ?? EMBEDDING_DIMENSIONS;
  const tokens = inputs.reduce((total, text) => {
    return total + Math.max(tokensOf(text), 1);
  }, 0);
  sendJson(res, 200, {
    object: 'list',
    model: body.model,
    data: inputs.map((text, index) => {
      return {
        object: 'embedding',
        index,
        embedding: featureHashEmbedding({ text, dimensions }),
      };
    }),
    usage: { prompt_tokens: tokens, total_tokens: tokens },
  });
  return `inputs=${inputs.length} dimensions=${dimensions}`;
};

const ROUTES = {
  'POST /v1/chat/completions': answerChat,
  'POST /v1/embeddings': answerEmbeddings,
};

const statusOf = (error) => {
  if (error instanceof RefusedRequestError) {
    return error.status;
  }
  return error instanceof UnsupportedSchemaError ? 501 : 500;
};

const answer = async ({ req, res, route }) => {
  const handler = Object.hasOwn(ROUTES, route) ? ROUTES[route] : undefined;
  const raw = await readBody(req);
  if (!handler) {
    throw refuse(404, `the model stub does not serve ${route}`);
  }
  return handler({ res, raw });
};

/** Creates the stub. `log` receives one line per request but `/health`. */
export const createModelStub = (args) => {
  const { log } = args;

  return createServer((req, res) => {
    const route = `${req.method} ${(req.url ?? '/').split('?')[0]}`;
    if (route === 'GET /health') {
      sendJson(res, 200, { status: 'ok' });
      return;
    }
    answer({ req, res, route })
      .then((outcome) => {
        log(`[model-stub] ${route} ${outcome}`);
      })
      .catch((error) => {
        const status = statusOf(error);
        log(`[model-stub] ${route} → ${status} ${error.message}`);
        if (res.headersSent) {
          res.destroy(error);
          return;
        }
        sendJson(res, status, {
          error: { message: `[model-stub] ${error.message}` },
        });
      });
  });
};

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const port = Number(process.env.PORT ?? 11434);
  createModelStub({ log: console.log }).listen(port, () => {
    console.log(`[model-stub] listening on :${port}`);
  });
}
