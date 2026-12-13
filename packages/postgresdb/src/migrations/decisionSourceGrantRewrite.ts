import { oldGlobMatches } from './srnRewriteVocabulary';

/**
 * A statement granting an action that answered a wait in place grants
 * `deciders:AnswerDecision` conditioned on the `deciders:SourceType` of the
 * decisions that wait now opens. Decisions are named per project, so an Allow
 * narrowed below every source in the project is not carried and a narrowed
 * Deny covers the project's decisions: the rewrite never widens what a
 * statement allows.
 */

const ANSWER = 'deciders:AnswerDecision';

const SOURCE_TYPE_KEY = 'deciders:SourceType';

/** Matches no real id, so only a `*` in its place matches it. */
const ANY = '\u0001';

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

export type DecisionSourceGrant = {
  /** The action the stored statements grant. */
  action: string;
  /** The `deciders:SourceType` the answer grant is conditioned on. */
  sourceType: string;
  /** The path under a project naming every source, `*` for each id. */
  everySource: string;
};

const projectOf = (name: string): string | undefined => {
  return /^srn:project\/([^/]+)/.exec(name)?.[1];
};

/** The project's decisions for a name reaching every source; `null` when narrowed. */
const decisionsOf = (args: {
  grant: DecisionSourceGrant;
  resource: string;
}): string | null => {
  const project = projectOf(args.resource);
  const everySource = `srn:project/${project ?? ANY}/${args.grant.everySource.replaceAll('*', ANY)}`;
  if (!oldGlobMatches(args.resource, everySource)) return null;
  return project === undefined
    ? args.resource
    : `srn:project/${project}/decision/*`;
};

/** The resources the answering statement names; `null` when none is left. */
const answerResource = (args: {
  grant: DecisionSourceGrant;
  statement: Statement;
}): { resource?: unknown } | null => {
  const { resource, effect } = args.statement;
  if (resource === undefined) return {};
  const names = isStringArray(resource)
    ? resource
    : typeof resource === 'string'
      ? [resource]
      : null;
  if (!names) return null;
  const mapped = names.flatMap((name) => {
    const decisions = decisionsOf({ grant: args.grant, resource: name });
    if (decisions) return [decisions];
    if (effect !== 'Deny') return [];
    return [`srn:project/${projectOf(name) ?? '*'}/decision/*`];
  });
  const unique = [...new Set(mapped)];
  if (unique.length === 0) return null;
  return { resource: typeof resource === 'string' ? unique[0] : unique };
};

const answerOf = (args: {
  grant: DecisionSourceGrant;
  statement: Statement;
}): Statement | null => {
  const resource = answerResource(args);
  if (!resource) return null;
  const base = isRecord(args.statement.condition)
    ? args.statement.condition
    : {};
  const equals = isRecord(base.StringEquals) ? base.StringEquals : {};
  return {
    ...args.statement,
    action: [ANSWER],
    ...resource,
    condition: {
      ...base,
      StringEquals: { ...equals, [SOURCE_TYPE_KEY]: args.grant.sourceType },
    },
  };
};

/** The statements one statement becomes, adding an answer grant not in `present`. */
const rewriteStatement = (args: {
  grant: DecisionSourceGrant;
  statement: Statement;
  present: Set<string>;
}): Statement[] => {
  const { grant, statement, present } = args;
  if (!holds(statement.action, grant.action)) return [statement];
  const kept = statement.action.filter((action) => {
    return action !== grant.action;
  });
  const out: Statement[] =
    kept.length > 0 ? [{ ...statement, action: kept }] : [];
  if (holds(kept, ANSWER)) return out;
  const answer = answerOf({ grant, statement });
  if (answer && !present.has(JSON.stringify(answer))) {
    out.push(answer);
    present.add(JSON.stringify(answer));
  }
  return out;
};

/** A rewrite of every statement reaching `grant.action`, at any depth. */
export const createDecisionSourceGrantRewrite = (
  grant: DecisionSourceGrant
): ((value: unknown) => unknown) => {
  const rewrite = (value: unknown): unknown => {
    if (Array.isArray(value)) {
      if (!value.some(isStatement)) return value.map(rewrite);
      const present = new Set(
        value.map((item) => {
          return JSON.stringify(item);
        })
      );
      return value.flatMap((item) => {
        return isStatement(item)
          ? rewriteStatement({ grant, statement: item, present })
          : [rewrite(item)];
      });
    }
    if (!isRecord(value)) return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => {
        return [key, rewrite(item)];
      })
    );
  };
  return rewrite;
};
