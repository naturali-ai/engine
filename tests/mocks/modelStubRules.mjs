// How modelStub.mjs decides an answer: a fixed list of rules over the messages,
// tools and schema of one chat completion, first match wins. Nothing here knows
// a tutorial or a smoke step by name — a prompt that needs a specific answer
// says so in its own words.
import { schemaValue } from './schemaValue.mjs';
import {
  buildToolArguments,
  forcedToolName,
  isUnforced,
  lastUserText,
  messageText,
  offeredFunctions,
} from './toolCalls.mjs';

/** A request the stub refuses, with the HTTP status it answers. */
export class RefusedRequestError extends Error {
  constructor(args) {
    super(args.message);
    this.status = args.status;
  }
}

const refuse = (status, message) => {
  return new RefusedRequestError({ status, message });
};

const QUOTE_LIMIT = 2000;
const ECHO_LIMIT = 200;

const instructionsOf = (messages) => {
  return messages
    .filter(({ role }) => {
      return role === 'system' || role === 'developer';
    })
    .map(messageText)
    .join('\n');
};

/** The tool results the model has not answered yet. */
const pendingToolResults = (messages) => {
  const lastOther = messages.findLastIndex(({ role }) => {
    return role !== 'tool';
  });
  return messages.slice(lastOther + 1).map(messageText);
};

const hasResultSinceUser = (messages) => {
  const lastUser = messages.findLastIndex(({ role }) => {
    return role === 'user';
  });
  return messages.slice(lastUser + 1).some(({ role }) => {
    return role === 'tool';
  });
};

// ── Tool calls ─────────────────────────────────────────────────────────────

const WRITING_TOOL = /(^|[_-])(write|create|update|delete|send|record)([_-]|$)/;

const hasWord = (text, word) => {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^\\w-])${escaped}($|[^\\w-])`, 'i').test(text);
};

/** The kebab-case action of a `<tool>_<action>` name, if it has one. */
const actionOf = (name) => {
  return name.match(/_([a-z]+(?:-[a-z0-9]+)+)$/)?.[1];
};

/** The user names the tool, its action, or the action's verb. */
const askedByUser = ({ name, text }) => {
  const action = actionOf(name);
  return [name, action, action?.split('-')[0]].some((word) => {
    return word !== undefined && hasWord(text, word);
  });
};

/** The instructions name the tool; a question asks for no write. */
const askedByInstructions = ({ name, text, instructions }) => {
  const isQuestion = text.trim().endsWith('?');
  return (
    hasWord(instructions, name) && !(isQuestion && WRITING_TOOL.test(name))
  );
};

const askedTools = ({ tools, text, instructions }) => {
  const byUser = tools.filter(({ name }) => {
    return askedByUser({ name, text });
  });
  if (byUser.length > 0) {
    return byUser;
  }
  return tools.filter(({ name }) => {
    return askedByInstructions({ name, text, instructions });
  });
};

/** Optional string properties the prompt spells out as `<name>: <value>`. */
const namedClauses = ({ parameters, text }) => {
  return Object.fromEntries(
    Object.keys(parameters?.properties ?? {}).flatMap((name) => {
      const clause = text.match(new RegExp(`\\b${name}:[ \\t]+(.+)`))?.[1];
      return clause ? [[name, clause.trim()]] : [];
    })
  );
};

const callTo = ({ tool, text }) => {
  const { name, parameters } = tool;
  return {
    name,
    input: {
      ...buildToolArguments({ parameters, text, fallback: text || 'unknown' }),
      ...namedClauses({ parameters, text }),
    },
  };
};

const chooseForced = ({ body, tools, text, instructions }) => {
  if (body.tool_choice === 'required') {
    if (tools.length === 0) {
      throw refuse(400, 'tool_choice is "required" but no tool is offered');
    }
    return askedTools({ tools, text, instructions })[0] ?? tools[0];
  }
  const name = forcedToolName(body.tool_choice);
  const match = tools.find((tool) => {
    return tool.name === name;
  });
  if (!match) {
    const offered = tools.map((tool) => {
      return tool.name;
    });
    throw refuse(
      400,
      `tool_choice forces "${name ?? JSON.stringify(body.tool_choice)}", which the request does not offer (offered: ${offered.join(', ') || 'none'})`
    );
  }
  return match;
};

const decideToolCalls = (context) => {
  const { body, tools, text, instructions } = context;
  if (!isUnforced(body.tool_choice)) {
    const tool = chooseForced(context);
    return { rule: 'forced-tool', calls: [callTo({ tool, text })] };
  }
  if (body.tool_choice === 'none' || hasResultSinceUser(body.messages)) {
    return undefined;
  }
  const asked = askedTools({ tools, text, instructions });
  if (asked.length === 0) {
    return undefined;
  }
  const chosen = body.parallel_tool_calls === false ? asked.slice(0, 1) : asked;
  return {
    rule: 'asked-tool',
    calls: chosen.map((tool) => {
      return callTo({ tool, text });
    }),
  };
};

// ── Text ───────────────────────────────────────────────────────────────────

const answerSchema = ({ body, text, instructions }) => {
  const format = body.response_format;
  if (!format || format.type === 'text') {
    return undefined;
  }
  if (format.type === 'json_object') {
    return JSON.stringify({ answer: text.slice(0, ECHO_LIMIT) });
  }
  if (format.type !== 'json_schema' || !format.json_schema?.schema) {
    throw refuse(501, `response_format "${format.type}" is not supported`);
  }
  return JSON.stringify(
    schemaValue({ schema: format.json_schema.schema, text, instructions })
  );
};

/** "Respond with a JSON array of strings": what the user stated, per line. */
const answerFacts = ({ text }) => {
  if (!/\bJSON array of strings\b/.test(text)) {
    return undefined;
  }
  const facts = [...text.matchAll(/^user: (.+)$/gm)]
    .map((match) => {
      return match[1].trim();
    })
    .filter((line) => {
      return !line.endsWith('?');
    });
  return JSON.stringify(facts);
};

/** `<1, 0.5 or 0>` offers options: the first one is taken. */
const firstOption = (options) => {
  const option = options.split(/,| or /)[0].trim();
  return Number.isNaN(Number(option)) ? JSON.stringify(option) : option;
};

/** "JSON … {"key": <…>}": the prompt's own template, filled in. */
const answerTemplate = ({ text, instructions }) => {
  const template = `${instructions}\n${text}`.match(
    /\bJSON\b[^{}\n]*(\{\s*"[^{}]*\})/
  )?.[1];
  if (!template) {
    return undefined;
  }
  const filled = template
    .replace(/"(?:\.\.\.|<[^">]*>)"/g, () => {
      return JSON.stringify(`About: ${text.slice(0, ECHO_LIMIT)}`);
    })
    .replace(/(:\s*)<([^">]*)>/g, (_match, colon, options) => {
      return `${colon}${firstOption(options)}`;
    });
  try {
    return JSON.stringify(JSON.parse(filled));
  } catch {
    throw refuse(501, `the JSON template ${template} cannot be filled`);
  }
};

const answerToolResult = ({ body }) => {
  const results = pendingToolResults(body.messages);
  return results.length > 0
    ? `The tool returned: ${results.join('\n').slice(0, QUOTE_LIMIT)}`
    : undefined;
};

/** "Reply with exactly: X", or an order to repeat the user's message. */
const answerExactly = ({ text, instructions }) => {
  if (/\brepeat the user's last message exactly\b/i.test(instructions)) {
    return text;
  }
  return `${text}\n${instructions}`
    .match(/\breply with (?:exactly|the single word):?[ \t]+"?([^"\n]+)/i)?.[1]
    .trim()
    .replace(/\.$/, '');
};

const answerEcho = ({ text }) => {
  return `Answer to: ${text.slice(0, ECHO_LIMIT)}`;
};

/** Every text rule, by the name it is logged under. */
const TEXT_RULES = {
  schema: answerSchema,
  facts: answerFacts,
  'json-template': answerTemplate,
  'tool-result': answerToolResult,
  'exact-reply': answerExactly,
  echo: answerEcho,
};

const PROSE_RULES = new Set(['tool-result', 'echo']);

/** "…, then add: X" ends a prose answer with X. */
const closing = ({ rule, instructions }) => {
  const addition = PROSE_RULES.has(rule)
    ? instructions.match(/\bthen add:[ \t]*(.+)/i)?.[1].trim()
    : undefined;
  return addition ? ` ${addition}` : '';
};

const decideText = (context) => {
  for (const [rule, answer] of Object.entries(TEXT_RULES)) {
    const content = answer(context);
    if (content !== undefined) {
      return { rule, content: `${content}${closing({ rule, ...context })}` };
    }
  }
  throw refuse(501, 'no rule answers this request');
};

/**
 * What to answer one validated chat completion: `{rule, calls}` or
 * `{rule, content}`. Throws `RefusedRequestError` for a request it cannot
 * honor.
 */
export const decideAnswer = (args) => {
  const { body } = args;
  const context = {
    body,
    tools: offeredFunctions(body),
    text: lastUserText(body.messages),
    instructions: instructionsOf(body.messages),
  };
  return decideToolCalls(context) ?? decideText(context);
};
