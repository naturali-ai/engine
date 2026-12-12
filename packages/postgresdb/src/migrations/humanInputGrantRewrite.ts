import { oldGlobMatches } from './srnRewriteVocabulary';

/**
 * A statement granting `orchestrations:SubmitHumanInput` grants answering the
 * decisions an orchestration run waits on instead: `deciders:AnswerDecision`
 * under `deciders:SourceType` `orchestration_run`, so nobody gains the right
 * to answer any other decision.
 */

const SUBMIT = 'orchestrations:SubmitHumanInput';

const ANSWER = 'deciders:AnswerDecision';

const SOURCE_TYPE_KEY = 'deciders:SourceType';

const SOURCE_TYPE = 'orchestration_run';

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

/** A run's name names the project's decisions; other names stay. */
const decisionResource = (resource: unknown): unknown => {
  const rename = (name: string) => {
    return name.replace(/\/orchestration(\/.*)?$/, '/decision/*');
  };
  if (typeof resource === 'string') return rename(resource);
  if (isStringArray(resource)) return [...new Set(resource.map(rename))];
  return resource;
};

/** The statement granting the answer the submit reached. */
const answerOf = (statement: Statement): Statement => {
  const condition = isRecord(statement.condition) ? statement.condition : {};
  const equals = isRecord(condition.StringEquals) ? condition.StringEquals : {};
  return {
    ...statement,
    action: [ANSWER],
    ...('resource' in statement
      ? { resource: decisionResource(statement.resource) }
      : {}),
    condition: {
      ...condition,
      StringEquals: { ...equals, [SOURCE_TYPE_KEY]: SOURCE_TYPE },
    },
  };
};

const reachesSubmit = (statement: Statement): boolean => {
  return statement.action.some((pattern) => {
    return oldGlobMatches(pattern, SUBMIT);
  });
};

const reachesAnswer = (statement: Statement): boolean => {
  return statement.action.some((pattern) => {
    return oldGlobMatches(pattern, ANSWER);
  });
};

/** A statement list with each submit grant turned into its answer grant. */
const rewriteStatements = (statements: unknown[]): unknown[] => {
  const present = new Set(
    statements.map((item) => {
      return JSON.stringify(item);
    })
  );
  return statements.flatMap((item) => {
    if (!isStatement(item) || !reachesSubmit(item)) return [item];
    const kept = item.action.filter((action) => {
      return action !== SUBMIT;
    });
    const out: unknown[] = kept.length > 0 ? [{ ...item, action: kept }] : [];
    const answer = answerOf(item);
    if (!reachesAnswer(item) && !present.has(JSON.stringify(answer))) {
      out.push(answer);
      present.add(JSON.stringify(answer));
    }
    return out;
  });
};

/** The value with every statement reaching the submit action rewritten. */
export const rewriteHumanInputGrants = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.some(isStatement)
      ? rewriteStatements(value).map((item) => {
          return isStatement(item) ? item : rewriteHumanInputGrants(item);
        })
      : value.map(rewriteHumanInputGrants);
  }
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      return [key, rewriteHumanInputGrants(item)];
    })
  );
};
