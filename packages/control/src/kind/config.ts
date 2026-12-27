import { ExpressionError } from '../expr/error';
import { evaluate } from '../expr/evaluate';
import {
  canonicalJson,
  isJsonObject,
  type JsonObject,
  type JsonValue,
  measureJson,
} from '../json';
import { compileSchema, pointerStep } from '../schema';
import { deadlineProblems } from './deadline';
import { own } from './machine';
import { holdersOf, isHolder, overlappingRoles } from './roles';
import type { Kind } from './types';

export type ConfigProblem = {
  code:
    | 'bad_deadline'
    | 'bad_memory'
    | 'bad_role'
    | 'bad_value'
    | 'invariant_violated'
    | 'not_canonical'
    | 'too_large';
  /** A JSON Pointer: in the config, or in the kind for what the kind states. */
  at: string;
  message: string;
};

/** As much as a memory may take. */
const MAX_CONFIG_BYTES = 64 * 1024;

const roleProblems = (kind: Kind, config: JsonObject): ConfigProblem[] => {
  const problems: ConfigProblem[] = [];
  const refuse = (at: string, message: string) => {
    problems.push({ code: 'bad_role', at: `/roles${at}`, message });
  };
  const roles = own(config, 'roles');
  if (!isJsonObject(roles)) {
    refuse('', 'binds each role to who has it');
    return problems;
  }
  for (const role of Object.keys(roles)) {
    if (!Object.hasOwn(kind.roles, role)) {
      refuse(pointerStep(role), 'the kind declares no such role');
    }
  }
  for (const role of Object.keys(kind.roles)) {
    const principals = own(roles, role);
    if (!Array.isArray(principals) || principals.length === 0) {
      refuse(`/${role}`, 'is a list with who has the role');
      continue;
    }
    for (const [index, principal] of principals.entries()) {
      if (isHolder(principal)) continue;
      refuse(`/${role}/${index}`, 'is exactly `{ type, id }`');
    }
  }
  return problems;
};

/** Two roles of one `{ type, id }`. A host also compares who is behind each. */
const overlapProblems = (kind: Kind, config: JsonObject): ConfigProblem[] => {
  const holders = Object.keys(kind.roles).flatMap((role) => {
    return holdersOf(config, role).map(({ type, id }) => {
      return { role, identities: [canonicalJson([type, id])] };
    });
  });
  return overlappingRoles({ kind, holders }).map((role) => {
    return {
      code: 'bad_role',
      at: `/roles/${role}`,
      message: 'is given to who has a role that must be of another',
    };
  });
};

const valueProblems = (kind: Kind, config: JsonValue): ConfigProblem[] => {
  const { mismatches } = compileSchema(kind.config)(config);
  if (mismatches.length > 0 || !isJsonObject(config)) {
    return mismatches.map((mismatch) => {
      return { code: 'bad_value', ...mismatch };
    });
  }
  const subject = own(config, 'subject');
  const problems = roleProblems(kind, config);
  if (typeof subject === 'string' && subject !== '') return problems;
  return [
    { code: 'bad_value', at: '/subject', message: 'names what is supervised' },
    ...problems,
  ];
};

const tryEvaluate = (args: {
  expression: JsonValue;
  config: JsonValue;
}): { value: JsonValue } | { error: string } => {
  const { expression, config } = args;
  try {
    return { value: evaluate({ expression, scope: { config } }) };
  } catch (error) {
    if (!(error instanceof ExpressionError)) throw error;
    return { error: error.message };
  }
};

const invariantProblems = (kind: Kind, config: JsonValue): ConfigProblem[] => {
  return (kind.config_invariants ?? []).flatMap((expression, index) => {
    const answer = tryEvaluate({ expression, config });
    if ('value' in answer && answer.value === true) return [];
    return [
      {
        code: 'invariant_violated' as const,
        at: `/config_invariants/${index}`,
        message: 'error' in answer ? answer.error : 'the config violates it',
      },
    ];
  });
};

const startMemory = (
  kind: Kind,
  config: JsonValue
): { memory: JsonObject; problems: ConfigProblem[] } => {
  const { initial, schema, max_bytes } = kind.memory;
  const memory: JsonObject = {};
  const problems: ConfigProblem[] = [];
  const refuse = (at: string, message: string) => {
    problems.push({ code: 'bad_memory', at: `/memory${at}`, message });
  };
  for (const [key, expression] of Object.entries(initial)) {
    const answer = tryEvaluate({ expression, config });
    if ('error' in answer) refuse(`/initial/${key}`, answer.error);
    else memory[key] = answer.value;
  }
  if (problems.length > 0) return { memory, problems };
  const size = measureJson(memory);
  if ('error' in size) {
    refuse('/initial', size.error);
    return { memory, problems };
  }
  if (size.bytes > max_bytes) {
    refuse('/max_bytes', `the initial memory has more than ${max_bytes} bytes`);
    return { memory, problems };
  }
  for (const { at, message } of compileSchema(schema)(memory).mismatches) {
    refuse(`/initial${at}`, message);
  }
  return { memory, problems };
};

const sizeProblem = (config: JsonValue): ConfigProblem | undefined => {
  const size = measureJson(config);
  if ('error' in size) {
    return { code: 'not_canonical', at: '', message: size.error };
  }
  if (size.bytes <= MAX_CONFIG_BYTES) return undefined;
  return {
    code: 'too_large',
    at: '',
    message: `a config has at most ${MAX_CONFIG_BYTES} bytes`,
  };
};

/**
 * Whether a supervision may be created with this config, and the declared
 * memory it starts with. The kind is one `validateKind` accepted.
 */
export const validateConfig = (args: {
  kind: Kind;
  config: JsonValue;
}):
  | { memory: JsonObject; problems: [] }
  | { memory: null; problems: ConfigProblem[] } => {
  const { kind, config } = args;
  const size = sizeProblem(config);
  if (size) return { memory: null, problems: [size] };
  const values = valueProblems(kind, config);
  if (values.length > 0 || !isJsonObject(config)) {
    return { memory: null, problems: values };
  }
  const start = startMemory(kind, config);
  const problems = [
    ...overlapProblems(kind, config),
    ...invariantProblems(kind, config),
    ...deadlineProblems({ kind, scope: { config } }),
    ...start.problems,
  ];
  if (problems.length > 0) return { memory: null, problems };
  return { memory: start.memory, problems: [] };
};
