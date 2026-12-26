// Reading a chat completion's tools and building a call to one of them, shared
// by the deterministic backend (modelStub.mjs) and the `tool_choice` shim in
// front of Ollama (ollamaToolChoiceProxy.mjs).

/** The text of one message, whatever content shape it uses. */
export const messageText = (message) => {
  const content = message?.content;
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        return typeof part === 'string' ? part : (part?.text ?? '');
      })
      .join(' ');
  }
  return '';
};

/** The text of the last user message. */
export const lastUserText = (messages) => {
  const userMessages = (Array.isArray(messages) ? messages : []).filter(
    (message) => {
      return message?.role === 'user';
    }
  );
  return messageText(userMessages.at(-1));
};

const stripTrailingPunctuation = (value) => {
  return value.replace(/[.,!?;:]+$/, '');
};

/**
 * Picks a plausible value for one schema property from the prompt.
 *
 * The tests assert only structure and key casing, so the value is cosmetic —
 * but a value lifted from the prompt keeps the output printed in a tutorial
 * honest (`ord_1042`, not a placeholder).
 */
const inferStringArgument = (args) => {
  const { name, description, text, fallback } = args;

  const named = text.match(
    new RegExp(`${name}\\s*(?:is|=|:)?\\s*"?([\\w.\\-/]+)"?`, 'i')
  );
  if (named?.[1]) {
    return stripTrailingPunctuation(named[1]);
  }

  const example = String(description ?? '').match(/e\.g\.\s*"?([\w.\-/]+)"?/i);
  if (example?.[1]) {
    return stripTrailingPunctuation(example[1]);
  }

  const idLike = text.match(/\b[a-z][a-z0-9]*_[A-Za-z0-9-]+\b/);
  if (idLike?.[0]) {
    return idLike[0];
  }

  const quoted = text.match(/"([^"]+)"|'([^']+)'/);
  if (quoted) {
    return quoted[1] ?? quoted[2];
  }

  return fallback;
};

/** A placeholder per non-string JSON Schema type, built fresh for each call. */
const PLACEHOLDER_BY_TYPE = {
  number: () => {
    return 1;
  },
  integer: () => {
    return 1;
  },
  boolean: () => {
    return true;
  },
  array: () => {
    return [];
  },
  object: () => {
    return {};
  },
};

const inferArgument = (args) => {
  const { schema, name, text, fallback } = args;
  if (Array.isArray(schema?.enum) && schema.enum.length > 0) {
    return schema.enum[0];
  }
  const type = schema?.type;
  if (typeof type === 'string' && Object.hasOwn(PLACEHOLDER_BY_TYPE, type)) {
    return PLACEHOLDER_BY_TYPE[type]();
  }
  return inferStringArgument({
    name,
    description: schema?.description,
    text,
    fallback,
  });
};

/** Properties the prompt spells out as `<name>: <value>`. */
const namedClauses = ({ parameters, text }) => {
  return Object.fromEntries(
    Object.keys(parameters?.properties ?? {}).flatMap((name) => {
      const clause = text.match(new RegExp(`\\b${name}:[ \\t]+(.+)`))?.[1];
      return clause ? [[name, clause.trim()]] : [];
    })
  );
};

/**
 * Builds arguments for the required properties of a tool, and for an optional
 * one only when the prompt spells it out: a placeholder there (`metadata`,
 * `path_prefix`) fails the call. A required string the prompt does not suggest
 * is the whole prompt.
 */
export const buildToolArguments = (args) => {
  const { parameters, text } = args;
  const fallback = text || 'unknown';
  const properties = parameters?.properties ?? {};
  const required = Array.isArray(parameters?.required)
    ? parameters.required
    : [];

  const inferred = Object.fromEntries(
    required
      .filter((name) => {
        return name in properties;
      })
      .map((name) => {
        return [
          name,
          inferArgument({ schema: properties[name], name, text, fallback }),
        ];
      })
  );
  return { ...inferred, ...namedClauses({ parameters, text }) };
};

/** The tool name a `tool_choice` object names, whichever spelling it uses. */
export const forcedToolName = (toolChoice) => {
  if (!toolChoice || typeof toolChoice !== 'object') {
    return undefined;
  }
  // OpenAI wire shape is {type:'function', function:{name}}; accept the
  // naturali engine-facing {type:'tool', tool_name} spelling too so a mock keeps
  // working if the provider layer changes how it serializes the field.
  return (
    toolChoice.function?.name ?? toolChoice.tool_name ?? toolChoice.toolName
  );
};

/** A `tool_choice` that asks for no particular call. */
export const isUnforced = (toolChoice) => {
  return !toolChoice || toolChoice === 'auto' || toolChoice === 'none';
};

/** The function definitions a request offers. */
export const offeredFunctions = (body) => {
  return (Array.isArray(body?.tools) ? body.tools : [])
    .map((tool) => {
      return tool?.function;
    })
    .filter((definition) => {
      return definition?.name;
    });
};

/** One `tool_calls` entry on the wire. */
export const toolCall = (args) => {
  return {
    id: `call_${Math.random().toString(36).slice(2, 12)}`,
    type: 'function',
    function: { name: args.name, arguments: JSON.stringify(args.input) },
  };
};
