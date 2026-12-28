import type { JsonValue } from '../json';
import { nowProblems } from './clock';
import { deadlineProblems } from './deadline';
import { expressionProblems } from './expressions';
import { flowProblems } from './flow';
import { readFormat } from './format';
import { nameProblems } from './names';
import { type KindProblem, sizeProblem } from './problem';
import { structureProblems } from './structure';
import type { Kind } from './types';

const MAX_KIND_BYTES = 256 * 1024;

/** Enough to mend a kind by: a small one may have a problem in every byte. */
const MAX_PROBLEMS = 100;

/** Each place is reported once for each rule it breaks. */
const firstDistinct = (problems: KindProblem[]): KindProblem[] => {
  const found = new Map<string, KindProblem>();
  for (const problem of problems) {
    if (found.size === MAX_PROBLEMS) break;
    found.set(`${problem.code} ${problem.at} ${problem.message}`, problem);
  }
  return [...found.values()];
};

/**
 * What publication refuses, up to `MAX_PROBLEMS`. The machine is followed only
 * once every name resolves, so a kind may show new problems after the first are
 * solved.
 */
export const validateKind = (
  value: JsonValue
): { kind: Kind; problems: [] } | { kind: null; problems: KindProblem[] } => {
  const size = sizeProblem({ value, what: 'kind', max: MAX_KIND_BYTES });
  if (size) return { kind: null, problems: [size] };
  const { kind, problems: format } = readFormat(value);
  if (!kind) return { kind, problems: format };
  const parts = [
    ...nameProblems(kind),
    ...structureProblems(kind),
    ...expressionProblems(kind),
  ];
  const problems = firstDistinct(
    parts.length > 0
      ? parts
      : [
          ...flowProblems(kind),
          ...nowProblems(kind),
          ...deadlineProblems({ kind, scope: {} }),
        ]
  );
  return problems.length > 0
    ? { kind: null, problems }
    : { kind, problems: [] };
};
