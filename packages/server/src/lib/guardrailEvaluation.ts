import createDebug from 'debug';

import type { ActionClass, GuardrailDocument } from './guardrailDocument';
import { DEFAULT_ACTION_CLASS, isActionClass } from './guardrailDocument';
import { evaluateLogic } from './jsonLogicMapping';
import { operandRootVarPath, walkLogicOperators } from './jsonLogicVars';
import { isPlainObject } from './plainObject';

const log = createDebug('naturali-engine:guardrails');

/**
 * What evaluating a guardrail against one tool call enacts. Composition takes
 * the strictest across every applying guardrail (guardrails.md — Attachment):
 *
 *   trip              — a `guard` class whose guard failed; hard stop
 *   block             — the `block` class; the call never runs
 *   require_decision  — the `require_decision` class; runs once approved
 *   execute           — the `execute` class, or a `guard` that passed
 */
export const GUARDRAIL_OUTCOMES = [
  'execute',
  'require_decision',
  'block',
  'trip',
] as const;

export type GuardrailOutcome = (typeof GUARDRAIL_OUTCOMES)[number];

/** Where a guardrail was attached — one record is emitted per scope. */
export type GuardrailScope = 'project' | 'agent' | 'tool';

/**
 * The three variable namespaces a `class` / `guard` expression reads over. Each
 * is optional; a missing namespace (or a missing key within one) resolves to
 * `null` and so fails closed — the invariant guards depend on.
 */
export type GuardrailEvaluationContext = {
  args?: Record<string, unknown>;
  context?: Record<string, unknown>;
  runtime?: Record<string, unknown>;
};

/** A guardrail resolved for a call, tagged with the scope it was attached at. */
export type AttachedGuardrail = {
  guardrailId: string;
  version: number;
  scope: GuardrailScope;
  document: GuardrailDocument;
};

/** The per-guardrail evaluation outcome (one is written per applying guardrail). */
export type GuardrailEvaluationResult = {
  guardrailId: string;
  version: number;
  scope: GuardrailScope;
  class: ActionClass;
  outcome: GuardrailOutcome;
  // The guard expression's boolean result; `null` when the class was not
  // `guard` (no guard was evaluated).
  guardResult: boolean | null;
};

export type ComposedGuardrailOutcome = {
  outcome: GuardrailOutcome;
  evaluations: GuardrailEvaluationResult[];
};

// `trip` outranks `block` so a failing guard's event and exception are never
// hidden by another guardrail's `block`; both stop the call.
const OUTCOME_RANK: Record<GuardrailOutcome, number> = {
  execute: 0,
  require_decision: 1,
  block: 2,
  trip: 3,
};

/** Returns the stricter of two outcomes (ties keep the first). */
export const strictestOutcome = (
  a: GuardrailOutcome,
  b: GuardrailOutcome
): GuardrailOutcome => {
  return OUTCOME_RANK[b] > OUTCOME_RANK[a] ? b : a;
};

// The object JSON Logic reads `var` dot-paths against. `args` /
// `guardrail_context` are opaque bags nothing rewrites, so a path resolves
// against exactly the casing the author wrote. Every namespace defaults to an
// empty object, so an absent one resolves to `null` (fail-closed) rather than
// an evaluator error.
const buildLogicContext = (context: GuardrailEvaluationContext) => {
  return {
    args: context.args ?? {},
    context: context.context ?? {},
    runtime: context.runtime ?? {},
  };
};

// Reads a dotted path (`runtime.projects.tool_calls.24h`) off the logic context,
// returning `undefined` when any segment is missing.
const getByPath = (root: unknown, path: string): unknown => {
  let node: unknown = root;
  for (const segment of path.split('.')) {
    if (!isPlainObject(node)) return undefined;
    node = node[segment];
  }
  return node;
};

const isFailClosedNamespacePath = (path: string): boolean => {
  return (
    path === 'runtime' ||
    path.startsWith('runtime.') ||
    path === 'context' ||
    path.startsWith('context.')
  );
};

// json-logic-engine coerces a `null` var operand to zero for these, so an
// unresolvable reference silently flips the comparison (`null < 100` → `true`).
// `==`/`!=` are excluded: `null` compares as itself there, so an absent key
// safely takes the "not equal" branch — documents intentionally rely on it.
const UNSAFE_COMPARISON_OPS: ReadonlySet<string> = new Set([
  '<',
  '<=',
  '>',
  '>=',
]);

// `args.*` is deliberately excluded: its `null`-coercion is a documented caveat
// callers guard against explicitly, not a fail-closed invariant to enforce here.
const isUnresolvedFailClosedVar = (args: {
  operand: unknown;
  depth: number;
  logicContext: Record<string, unknown>;
}): boolean => {
  const path = operandRootVarPath({ operand: args.operand, depth: args.depth });
  if (path === undefined || !isFailClosedNamespacePath(path)) return false;
  const value = getByPath(args.logicContext, path);
  return value === null || value === undefined;
};

/**
 * Whether `expression` contains a `<` / `<=` / `>` / `>=` comparison with a
 * direct operand that is an unresolved `runtime.*`/`context.*` var — the exact
 * shape whose `null → 0` coercion silently turns an unresolvable reference
 * into a passing comparison. Scoped to just these operators (not
 * every `var` reference anywhere in the expression) so an `==`-based
 * conditional that intentionally treats "unconfirmed" as its own branch —
 * a normal, safe use of `null`'s own equality — is left alone.
 */
const hasUnsafeComparisonWithUnresolvedVar = (
  expression: unknown,
  logicContext: Record<string, unknown>
): boolean => {
  let unsafe = false;
  walkLogicOperators({
    node: expression,
    depth: 0,
    visit: ({ operator, argument, depth }) => {
      if (unsafe || !UNSAFE_COMPARISON_OPS.has(operator)) return;
      const operands = Array.isArray(argument) ? argument : [argument];
      unsafe = operands.some((operand) => {
        return isUnresolvedFailClosedVar({ operand, depth, logicContext });
      });
    },
  });
  return unsafe;
};

/**
 * Resolves the action class for a call. A literal `class` is returned directly;
 * a JSON Logic `class` expression is evaluated and its result kept only if it is
 * a valid class. Anything else — a missing key (`null`), a typo, a number, an
 * evaluator error, or an unsafe `<`/`<=`/`>`/`>=` comparison over an
 * unresolvable `runtime.*`/`context.*` var — resolves to `default_class`, itself
 * defaulting to `require_decision` (fail-closed): a misconfigured or
 * under-resolved classification never grants autonomy.
 */
const resolveClass = (
  document: GuardrailDocument,
  logicContext: Record<string, unknown>
): ActionClass => {
  if (isActionClass(document.class)) {
    return document.class;
  }
  let result: unknown;
  try {
    if (
      isPlainObject(document.class) &&
      hasUnsafeComparisonWithUnresolvedVar(document.class, logicContext)
    ) {
      result = null;
    } else {
      result = evaluateLogic(document.class, logicContext);
    }
  } catch {
    result = null;
  }
  if (isActionClass(result)) {
    return result;
  }
  return isActionClass(document.default_class)
    ? document.default_class
    : DEFAULT_ACTION_CLASS;
};

/**
 * Whether a `guard`-class call's guard passes. One with no guard expression fails
 * closed (nothing to pass); an evaluator error, or an unsafe `<`/`<=`/`>`/`>=`
 * comparison over an unresolvable `runtime.*`/`context.*` var, counts as a failed
 * guard — forgetting to supply context tightens the posture, never loosens
 * it. The unresolved-var check runs *before* evaluation so a comparison
 * operator's `null → 0` coercion (`{ "<": [{ "var":
 * "runtime.projects.tool_calls.24h" }, 100] }` passing when the provider could not
 * resolve the key) can never flip an unresolvable reference into a passing
 * guard. Plain
 * JS truthiness matches the JSON Logic convention used elsewhere in the
 * server.
 */
const guardPasses = (
  document: GuardrailDocument,
  logicContext: Record<string, unknown>
): boolean => {
  if (!isPlainObject(document.guard)) {
    return false;
  }
  if (hasUnsafeComparisonWithUnresolvedVar(document.guard, logicContext)) {
    return false;
  }
  try {
    return Boolean(evaluateLogic(document.guard, logicContext));
  } catch {
    return false;
  }
};

/**
 * Evaluates one guardrail against a call: resolves the class, then maps it to
 * an outcome. `execute`, `require_decision` and `block` are their own outcome;
 * `guard` executes iff its guard passes, otherwise trips.
 */
export const evaluateGuardrail = (args: {
  guardrail: AttachedGuardrail;
  context: GuardrailEvaluationContext;
}): GuardrailEvaluationResult => {
  const { guardrail } = args;
  const logicContext = buildLogicContext(args.context);
  const klass = resolveClass(guardrail.document, logicContext);

  const base = {
    guardrailId: guardrail.guardrailId,
    version: guardrail.version,
    scope: guardrail.scope,
    class: klass,
  };

  if (klass !== 'guard') {
    return { ...base, outcome: klass, guardResult: null };
  }
  const guardResult = guardPasses(guardrail.document, logicContext);
  return {
    ...base,
    outcome: guardResult ? 'execute' : 'trip',
    guardResult,
  };
};

/**
 * Evaluates every guardrail applying to a call and returns the strictest
 * outcome across them (guardrails.md — Attachment). Composition is
 * order-independent and can only tighten: `execute` is the identity, and any
 * failing guard yields `trip`, which outranks every other outcome. An empty
 * set means no guardrail gates the call, so it executes.
 */
export const composeGuardrailOutcome = (args: {
  guardrails: AttachedGuardrail[];
  context: GuardrailEvaluationContext;
}): ComposedGuardrailOutcome => {
  const evaluations = args.guardrails.map((guardrail) => {
    return evaluateGuardrail({ guardrail, context: args.context });
  });

  const outcome = evaluations.reduce<GuardrailOutcome>((acc, evaluation) => {
    return strictestOutcome(acc, evaluation.outcome);
  }, 'execute');

  log(
    'composeGuardrailOutcome: guardrails=%d outcome=%s',
    args.guardrails.length,
    outcome
  );

  return { outcome, evaluations };
};
