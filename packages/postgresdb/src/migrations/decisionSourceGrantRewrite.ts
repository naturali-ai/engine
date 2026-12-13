import { oldGlobMatches } from './srnRewriteVocabulary';

/**
 * A statement granting an action that answered a wait in place grants
 * `deciders:AnswerDecision` conditioned on the `deciders:SourceType` of the
 * decisions that wait now opens. Decisions are named per project, so a name
 * narrowed below every source in the project carries over as a
 * `StringLike deciders:Source` on the project's decisions, Allow and Deny
 * alike: the rewrite neither widens nor narrows what a statement reaches.
 */

const ANSWER = 'deciders:AnswerDecision';

const SOURCE_TYPE_KEY = 'deciders:SourceType';

const SOURCE_KEY = 'deciders:Source';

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
  if (
    !oldGlobMatches(args.resource, everySource) &&
    args.resource !== `srn:project/${project}`
  ) {
    return null;
  }
  return project === undefined
    ? args.resource
    : `srn:project/${project}/decision/*`;
};

/**
 * The `deciders:Source` pattern a narrowed name becomes: verbatim, or, for an
 * exact name above the source, every name under it, as an SRN parent reaches
 * its children.
 */
const sourcePatternOf = (args: {
  grant: DecisionSourceGrant;
  resource: string;
}): string => {
  const { resource } = args;
  const depth = resource.split('/').length - 2;
  const sourceDepth = args.grant.everySource.split('/').length;
  return resource.endsWith('*') || depth >= sourceDepth
    ? resource
    : `${resource}/*`;
};

type Reach = {
  /** The project-wide resources of the answering statement. */
  whole: string[];
  /** Each narrowed name's project decisions and source pattern. */
  narrowed: Array<{ resource: string; source: string }>;
};

/** What each name of the statement reaches; a name in no project reaches no source. */
const reachOf = (args: {
  grant: DecisionSourceGrant;
  names: string[];
}): Reach => {
  const reach: Reach = { whole: [], narrowed: [] };
  for (const name of args.names) {
    const decisions = decisionsOf({ grant: args.grant, resource: name });
    if (decisions) {
      reach.whole.push(decisions);
      continue;
    }
    const project = projectOf(name);
    if (project === undefined) continue;
    reach.narrowed.push({
      resource: `srn:project/${project}/decision/*`,
      source: sourcePatternOf({ grant: args.grant, resource: name }),
    });
  }
  return reach;
};

const conditionOf = (args: {
  grant: DecisionSourceGrant;
  statement: Statement;
  source?: string;
}): Record<string, unknown> => {
  const base = isRecord(args.statement.condition)
    ? args.statement.condition
    : {};
  const equals = isRecord(base.StringEquals) ? base.StringEquals : {};
  const like = isRecord(base.StringLike) ? base.StringLike : {};
  return {
    ...base,
    StringEquals: { ...equals, [SOURCE_TYPE_KEY]: args.grant.sourceType },
    ...(args.source === undefined
      ? {}
      : { StringLike: { ...like, [SOURCE_KEY]: args.source } }),
  };
};

/** The answering statements; none for a resource that is no name. */
const answersOf = (args: {
  grant: DecisionSourceGrant;
  statement: Statement;
}): Statement[] => {
  const { grant, statement } = args;
  const answer = (resource: { resource?: unknown }, source?: string) => {
    return {
      ...statement,
      action: [ANSWER],
      ...resource,
      condition: conditionOf({ grant, statement, source }),
    };
  };
  const { resource } = statement;
  if (resource === undefined) return [answer({})];
  const single = typeof resource === 'string';
  const names = isStringArray(resource) ? resource : single ? [resource] : null;
  if (!names) return [];
  const shaped = (names: string[]) => {
    return { resource: single ? names[0] : names };
  };
  const reach = reachOf({ grant, names });
  const whole = [...new Set(reach.whole)];
  return [
    ...(whole.length > 0 ? [answer(shaped(whole))] : []),
    ...reach.narrowed.map(({ resource: decisions, source }) => {
      return answer(shaped([decisions]), source);
    }),
  ];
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
  for (const answer of answersOf({ grant, statement })) {
    if (present.has(JSON.stringify(answer))) continue;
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
