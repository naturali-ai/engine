import { canonicalJson, CanonicalJsonError, type JsonValue } from '../json';
import { expressionProblems } from './expressions';
import { flowProblems } from './flow';
import { readFormat } from './format';
import { nameProblems } from './names';
import type { KindProblem } from './problem';
import { structureProblems } from './structure';
import type { Kind } from './types';

const MAX_KIND_BYTES = 256 * 1024;

const sizeProblem = (value: JsonValue): KindProblem | undefined => {
  try {
    const text = canonicalJson(value);
    if (new TextEncoder().encode(text).length <= MAX_KIND_BYTES) return;
    return {
      code: 'too_large',
      at: '/',
      message: `a kind has at most ${MAX_KIND_BYTES} bytes`,
    };
  } catch (error) {
    if (!(error instanceof CanonicalJsonError)) throw error;
    return { code: 'not_canonical', at: '/', message: error.message };
  }
};

/** Each place is reported once for each rule it breaks. */
const distinct = (problems: KindProblem[]): KindProblem[] => {
  return [
    ...new Map(
      problems.map((problem) => {
        return [`${problem.code} ${problem.at} ${problem.message}`, problem];
      })
    ).values(),
  ];
};

/**
 * What publication refuses. The flow of the machine is read only once every
 * name resolves, so a kind may show new problems after the first are solved.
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
  const problems =
    parts.length > 0 ? distinct(parts) : distinct(flowProblems(kind));
  return problems.length > 0
    ? { kind: null, problems }
    : { kind, problems: [] };
};
