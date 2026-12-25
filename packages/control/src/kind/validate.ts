import { type JsonValue, measureJson } from '../json';
import { clockProblems } from './clock';
import { deadlineProblems } from './deadline';
import { expressionProblems } from './expressions';
import { flowProblems } from './flow';
import { readFormat } from './format';
import { nameProblems } from './names';
import type { KindProblem } from './problem';
import { structureProblems } from './structure';
import type { Kind } from './types';

const MAX_KIND_BYTES = 256 * 1024;

const sizeProblem = (value: JsonValue): KindProblem | undefined => {
  const size = measureJson(value);
  if ('error' in size) {
    return { code: 'not_canonical', at: '', message: size.error };
  }
  if (size.bytes <= MAX_KIND_BYTES) return undefined;
  return {
    code: 'too_large',
    at: '',
    message: `a kind has at most ${MAX_KIND_BYTES} bytes`,
  };
};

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
  const size = sizeProblem(value);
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
          ...clockProblems(kind),
          ...deadlineProblems({ kind, scope: {} }),
        ]
  );
  return problems.length > 0
    ? { kind: null, problems }
    : { kind, problems: [] };
};
