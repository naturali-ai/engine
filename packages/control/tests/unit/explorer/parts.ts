import type { State } from './model';

/** What is known of the parts of one exploration. */
type Known = {
  /** A number for each JSON, and the number of each object seen. */
  numbers: Map<string, number>;
  numberOf: WeakMap<object, number>;
  firsts: unknown[];
  answers: Map<string, unknown>;
};

const KNOWN = new WeakMap<object, Known>();

const knownIn = (exploring: object): Known => {
  const known = KNOWN.get(exploring) ?? {
    numbers: new Map(),
    numberOf: new WeakMap(),
    firsts: [],
    answers: new Map(),
  };
  KNOWN.set(exploring, known);
  return known;
};

/**
 * Two parts of a state have the same number when they are the same JSON. The
 * same few parts are in most states, and nobody changes one in place, so each
 * is written once.
 */
const numberOf = ({ numbers, numberOf: seen, firsts }: Known, part: object) => {
  const known = seen.get(part);
  if (known !== undefined) return known;
  const text = JSON.stringify(part);
  const number = numbers.get(text) ?? firsts.length;
  if (number === firsts.length) {
    numbers.set(text, number);
    firsts.push(part);
  }
  seen.set(part, number);
  return number;
};

const isObject = (part: unknown): part is object => {
  return typeof part === 'object' && part !== null;
};

const keyIn = (known: Known, parts: unknown[]): string => {
  let key = '';
  for (const part of parts) {
    if (isObject(part)) key += `#${numberOf(known, part)}`;
    else if (typeof part === 'string') key += `"${part.length}:${part}`;
    else key += `,${part}`;
  }
  return key;
};

/** What `answer` makes of these parts and of nothing else, asked once. */
export const once = <T>(
  exploring: object,
  [name, ...parts]: [name: string, ...unknown[]],
  answer: () => T
): T => {
  const known = knownIn(exploring);
  const key = name + keyIn(known, parts);
  const { answers } = known;
  const found = answers.get(key);
  if (found !== undefined) return found as T;
  const made = answer();
  answers.set(key, made);
  return made;
};

/** The same for two states that are the same JSON, and for no others. */
export const keyOf = <W>(exploring: object, state: State<W>): string => {
  return keyIn(knownIn(exploring), Object.values(state));
};

/** The state, with each part the one object that every state has. */
export const sharing = <W>(exploring: object, state: State<W>): State<W> => {
  const known = knownIn(exploring);
  const parts = Object.entries(state).map(([name, part]) => {
    return [name, isObject(part) ? known.firsts[numberOf(known, part)] : part];
  });
  return Object.fromEntries(parts);
};
