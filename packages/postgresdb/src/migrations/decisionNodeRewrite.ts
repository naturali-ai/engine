/**
 * Rewrites a stored orchestration graph's `human`, `webhook` and `approval`
 * nodes into `decision` nodes. `orchestrations.nodes` holds them camelCase and
 * `orchestration_versions.config.nodes` snake_case, so each field is named in
 * both spellings.
 *
 * - `human` becomes one `value` question named `input` (its `output_schema`,
 *   else any object) a person answers; its `input_mapping` becomes `input`.
 *   Its output moves under `input.value`, so every `var` path reading it — its
 *   own `state_mapping`'s `output.…`, any node's `nodes.<id>.…` — follows.
 * - `webhook` (receive is its only mode) becomes the same, its question any
 *   object, answered by the caller that delivered the callback.
 * - `approval` becomes a decision on `proposed_action`.
 */

type Casing = 'camel' | 'snake';

type Node = Record<string, unknown>;

const FIELDS = {
  camel: {
    toolId: 'toolId',
    inputMapping: 'inputMapping',
    stateMapping: 'stateMapping',
    outputSchema: 'outputSchema',
    expiresIn: 'expiresIn',
    proposedAction: 'proposedAction',
  },
  snake: {
    toolId: 'tool_id',
    inputMapping: 'input_mapping',
    stateMapping: 'state_mapping',
    outputSchema: 'output_schema',
    expiresIn: 'expires_in',
    proposedAction: 'proposed_action',
  },
} as const;

export const VALUE_QUESTION_NAME = 'input';

/** A carried wait of a person never expired; it gets the longest window. */
export const LONGEST_EXPIRY_SECONDS = 2_592_000;

const SHORTEST_EXPIRY_SECONDS = 60;

const DEFAULT_PROMPT = 'Human input required.';

const CALLBACK_PROMPT = 'Waiting for a callback.';

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
};

/** The node types whose wait becomes one `value` question a person answers. */
const VALUE_WAITS: Record<string, string> = {
  human: DEFAULT_PROMPT,
  webhook: CALLBACK_PROMPT,
};

const isValueWait = (node: unknown): node is Node & { id: string } => {
  return (
    isRecord(node) &&
    typeof node.type === 'string' &&
    node.type in VALUE_WAITS &&
    typeof node.id === 'string'
  );
};

const without = (node: Node, keys: string[]): Node => {
  return Object.fromEntries(
    Object.entries(node).filter(([key]) => {
      return !keys.includes(key);
    })
  );
};

/** The one `value` question a `human` node's wait becomes. */
export const humanQuestion = (args: {
  prompt: unknown;
  schema: unknown;
  fallback?: string;
}): Record<string, unknown> => {
  return Object.fromEntries([
    ['type', 'value'],
    ['name', VALUE_QUESTION_NAME],
    [
      'instructions',
      typeof args.prompt === 'string' && args.prompt.trim() !== ''
        ? args.prompt
        : (args.fallback ?? DEFAULT_PROMPT),
    ],
    ['schema', isRecord(args.schema) ? args.schema : { type: 'object' }],
  ]);
};

/** A `var` path that read `prefix…` now reads `prefix.input.value…`. */
const movedPath = (path: string, prefix: string): string => {
  const target = `${prefix}.${VALUE_QUESTION_NAME}.value`;
  if (path === prefix) return target;
  if (path.startsWith(`${prefix}.`)) {
    return `${target}${path.slice(prefix.length)}`;
  }
  return path;
};

/** Every JSON Logic `var` in `value` reading under one of `prefixes`, moved. */
export const moveVarPaths = (value: unknown, prefixes: string[]): unknown => {
  if (Array.isArray(value)) {
    return value.map((item) => {
      return moveVarPaths(item, prefixes);
    });
  }
  if (!isRecord(value)) return value;
  const keys = Object.keys(value);
  if (keys.length === 1 && keys[0] === 'var') {
    const operand = value.var;
    const move = (path: string) => {
      return prefixes.reduce((moved, prefix) => {
        return moved === path ? movedPath(path, prefix) : moved;
      }, path);
    };
    if (typeof operand === 'string') return { var: move(operand) };
    if (Array.isArray(operand) && typeof operand[0] === 'string') {
      return { var: [move(operand[0]), ...operand.slice(1)] };
    }
    return value;
  }
  return Object.fromEntries(
    keys.map((key) => {
      return [key, moveVarPaths(value[key], prefixes)];
    })
  );
};

const clampExpiry = (value: unknown): number | undefined => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.min(
    LONGEST_EXPIRY_SECONDS,
    Math.max(SHORTEST_EXPIRY_SECONDS, Math.round(value))
  );
};

const fromValueWait = (node: Node, casing: Casing): Node => {
  const f = FIELDS[casing];
  const rest = without(node, [
    'type',
    'prompt',
    'options',
    'mode',
    f.inputMapping,
    f.outputSchema,
  ]);
  const stateMapping = node[f.stateMapping];
  return {
    ...rest,
    type: 'decision',
    questions: [
      humanQuestion({
        prompt: node.prompt,
        schema: node[f.outputSchema],
        fallback: VALUE_WAITS[String(node.type)],
      }),
    ],
    answerer: { type: 'person' },
    ...(node[f.inputMapping] === undefined
      ? {}
      : { input: node[f.inputMapping] }),
    [f.expiresIn]: LONGEST_EXPIRY_SECONDS,
    ...(stateMapping === undefined
      ? {}
      : { [f.stateMapping]: moveVarPaths(stateMapping, ['output']) }),
  };
};

const fromApproval = (node: Node, casing: Casing): Node => {
  const f = FIELDS[casing];
  const rest = without(node, ['type', f.toolId, 'arguments', f.expiresIn]);
  const expiresIn = clampExpiry(node[f.expiresIn]);
  return {
    ...rest,
    type: 'decision',
    [f.proposedAction]: {
      [f.toolId]: node[f.toolId],
      ...(isRecord(node.arguments) ? { arguments: node.arguments } : {}),
    },
    ...(expiresIn === undefined ? {} : { [f.expiresIn]: expiresIn }),
  };
};

/**
 * The graph with every `human`, `webhook` and `approval` node rewritten, and
 * every path reading a `human` or `webhook` node's output moved;
 * `outputMapping` is the graph's own.
 */
export const rewriteGraph = (args: {
  nodes: unknown[];
  outputMapping: unknown;
  casing: Casing;
}): { nodes: unknown[]; outputMapping: unknown } => {
  const humanIds = args.nodes.flatMap((node) => {
    return isValueWait(node) ? [node.id] : [];
  });
  const prefixes = humanIds.flatMap((id) => {
    return [`nodes.${id}`, `state.nodes.${id}`];
  });
  const nodes = args.nodes.map((node) => {
    if (!isRecord(node)) return node;
    const rewritten = isValueWait(node)
      ? fromValueWait(node, args.casing)
      : node.type === 'approval'
        ? fromApproval(node, args.casing)
        : node;
    return prefixes.length === 0
      ? rewritten
      : moveVarPaths(rewritten, prefixes);
  });
  return {
    nodes,
    outputMapping:
      prefixes.length === 0
        ? args.outputMapping
        : moveVarPaths(args.outputMapping, prefixes),
  };
};
