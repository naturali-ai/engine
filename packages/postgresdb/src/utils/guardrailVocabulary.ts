/**
 * A guardrail document in the class vocabulary `execute | guard |
 * require_decision | block`, read from the letter form `A | B | C | D` with
 * `escalate`. A failing guard always trips, so `escalate: true` becomes a class
 * that requires a decision when the guard fails.
 * expand-contract: 2026-12-13-guardrail-outcomes
 */
const CLASS_BY_LETTER: Record<string, string> = {
  A: 'execute',
  B: 'guard',
  C: 'require_decision',
  D: 'block',
};

const CLASS_NAMES = new Set(Object.values(CLASS_BY_LETTER));

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
};

const stringLiterals = (value: unknown, found: Set<string>): Set<string> => {
  if (typeof value === 'string') found.add(value);
  else if (Array.isArray(value)) {
    for (const item of value) stringLiterals(item, found);
  } else if (isRecord(value)) {
    for (const item of Object.values(value)) stringLiterals(item, found);
  }
  return found;
};

// An expression is in the letter form when it yields a letter and names no
// class: a new expression names the classes it resolves to.
const isLetterExpression = (expression: unknown): boolean => {
  const literals = [...stringLiterals(expression, new Set())];
  return (
    literals.some((literal) => {
      return literal in CLASS_BY_LETTER;
    }) &&
    !literals.some((literal) => {
      return CLASS_NAMES.has(literal);
    })
  );
};

/** Whether a stored document is in the letter form. */
export const isLetterGuardrailDocument = (document: unknown): boolean => {
  if (!isRecord(document)) return false;
  if ('escalate' in document) return true;
  if (
    typeof document.default_class === 'string' &&
    document.default_class in CLASS_BY_LETTER
  ) {
    return true;
  }
  if (typeof document.class === 'string') {
    return document.class in CLASS_BY_LETTER;
  }
  return isLetterExpression(document.class);
};

const guardClass = (args: { guard: unknown; escalate: boolean }): unknown => {
  if (!args.escalate || args.guard === undefined) return 'guard';
  return { if: [args.guard, 'execute', 'require_decision'] };
};

const rewriteClass = (args: {
  klass: unknown;
  guard: unknown;
  escalate: boolean;
}): unknown => {
  const named = (letter: string): unknown => {
    return letter === 'B'
      ? guardClass({ guard: args.guard, escalate: args.escalate })
      : CLASS_BY_LETTER[letter];
  };
  if (typeof args.klass === 'string') {
    return args.klass in CLASS_BY_LETTER ? named(args.klass) : args.klass;
  }
  // An unrecognised result is `null`, which resolves to `default_class`.
  const branches = Object.keys(CLASS_BY_LETTER).flatMap((letter) => {
    return [{ '==': [args.klass, letter] }, named(letter)];
  });
  return { if: [...branches, null] };
};

export const withGuardrailClasses = <T>(document: T): T | object => {
  if (!isRecord(document) || !isLetterGuardrailDocument(document)) {
    return document;
  }
  const { escalate: escalateValue, ...rest } = document;
  const escalate = escalateValue === true && document.guard !== undefined;
  const klass = rewriteClass({
    klass: document.class,
    guard: document.guard,
    escalate,
  });
  const oldDefault =
    typeof document.default_class === 'string'
      ? (CLASS_BY_LETTER[document.default_class] ?? document.default_class)
      : undefined;
  const next: Record<string, unknown> = { ...rest, class: klass };
  if (escalate) {
    // The guard lives in the class; a failing comparison there resolves to
    // `default_class`, which requires a decision as the escalation did.
    delete next.guard;
    next.default_class = oldDefault === 'block' ? 'block' : 'require_decision';
  } else if (oldDefault !== undefined) {
    next.default_class = oldDefault;
  }
  return next;
};

/** A guardrail version's `{ document }` with the document read as above. */
export const withGuardrailConfigClasses = <T>(config: T): T | object => {
  if (!isRecord(config) || !isRecord(config.document)) return config;
  const document = withGuardrailClasses(config.document);
  return document === config.document ? config : { ...config, document };
};

/** An agent version's config with `on_approval_expiry` read as `on_decision_expiry`. */
export const withDecisionExpiry = <T>(config: T): T | object => {
  if (!isRecord(config) || !('on_approval_expiry' in config)) return config;
  const { on_approval_expiry: value, ...rest } = config;
  return 'on_decision_expiry' in rest
    ? rest
    : { ...rest, on_decision_expiry: value };
};
