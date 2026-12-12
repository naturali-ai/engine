import { oldGlobMatches } from './srnRewriteVocabulary';

/**
 * A statement granting `playbooks:ConfirmPlaybookCaseNode` grants answering
 * the decision a playbook `decision` node opens: `deciders:AnswerDecision`
 * conditioned on `deciders:SourceType` `playbook_case`. Decisions are named
 * per project, not per playbook, so an Allow narrowed to some playbooks or
 * cases is not carried and a narrowed Deny covers the project's decisions:
 * the rewrite never widens what a statement allows.
 */
export const CONFIRM = 'playbooks:ConfirmPlaybookCaseNode';

const ANSWER = 'deciders:AnswerDecision';

const SOURCE_TYPE_KEY = 'deciders:SourceType';

const SOURCE_TYPE = 'playbook_case';

type Statement = Record<string, unknown> & { action: string[] };

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
};

const isStringArray = (value: unknown): value is string[] => {
  return (
    Array.isArray(value) &&
    value.every((item) => {
      return typeof item === 'string';
    })
  );
};

const isStatement = (value: unknown): value is Statement => {
  return (
    isRecord(value) &&
    (value.effect === 'Allow' || value.effect === 'Deny') &&
    isStringArray(value.action)
  );
};

const holds = (patterns: string[], action: string): boolean => {
  return patterns.some((pattern) => {
    return oldGlobMatches(pattern, action);
  });
};

/** Matches no real id, so only a `*` in its place matches it. */
const ANY = '\u0001';

/**
 * The project's decisions for a resource reaching every case of the project
 * it names; `null` for one narrowed to some playbooks or cases.
 */
const decisionsOf = (resource: string): string | null => {
  const project = /^srn:project\/([^/]+)/.exec(resource)?.[1];
  const everyCase = `srn:project/${project ?? ANY}/playbook/${ANY}/playbook_case/${ANY}`;
  if (!oldGlobMatches(resource, everyCase)) return null;
  return project === undefined ? resource : `srn:project/${project}/decision/*`;
};

/** The resources the answering statement names; `null` when none is left. */
const answerResource = (args: {
  resource: unknown;
  effect: unknown;
}): { resource?: unknown } | null => {
  if (args.resource === undefined) return {};
  const names = isStringArray(args.resource)
    ? args.resource
    : typeof args.resource === 'string'
      ? [args.resource]
      : null;
  if (!names) return null;
  const mapped = names.flatMap((name) => {
    const decisions = decisionsOf(name);
    if (decisions) return [decisions];
    if (args.effect !== 'Deny') return [];
    const project = /^srn:project\/([^/]+)/.exec(name)?.[1] ?? '*';
    return [`srn:project/${project}/decision/*`];
  });
  const unique = [...new Set(mapped)];
  if (unique.length === 0) return null;
  return {
    resource: typeof args.resource === 'string' ? unique[0] : unique,
  };
};

const conditioned = (condition: unknown): Record<string, unknown> => {
  const base = isRecord(condition) ? condition : {};
  const equals = isRecord(base.StringEquals) ? base.StringEquals : {};
  return {
    ...base,
    StringEquals: { ...equals, [SOURCE_TYPE_KEY]: SOURCE_TYPE },
  };
};

/** The statements one statement becomes; itself when it reaches no confirmation. */
const rewriteStatement = (statement: Statement): Statement[] => {
  if (!holds(statement.action, CONFIRM)) return [statement];
  const kept = statement.action.filter((action) => {
    return action !== CONFIRM;
  });
  const out: Statement[] =
    kept.length > 0 ? [{ ...statement, action: kept }] : [];
  if (holds(kept, ANSWER)) return out;
  const resource = answerResource({
    resource: statement.resource,
    effect: statement.effect,
  });
  if (!resource) return out;
  out.push({
    ...statement,
    action: [ANSWER],
    ...resource,
    condition: conditioned(statement.condition),
  });
  return out;
};

/** The value with every statement reaching a playbook confirmation rewritten. */
export const rewritePlaybookConfirmGrants = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    if (value.some(isStatement)) {
      return value.flatMap((item) => {
        return isStatement(item)
          ? rewriteStatement(item)
          : [rewritePlaybookConfirmGrants(item)];
      });
    }
    return value.map(rewritePlaybookConfirmGrants);
  }
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      return [key, rewritePlaybookConfirmGrants(item)];
    })
  );
};
