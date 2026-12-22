import { Op } from '@ttoss/postgresdb';

import { db } from '../db';
import type { PlaybookNodeView } from './playbookState';

/** At most this many characters of one changed value a turn injects. */
export const MAX_TURN_CASE_CHANGE_VALUE = 500;

/**
 * The entries a person or a client makes. An `output` is left out: the engine
 * computes it from these.
 */
const VERB_OF = {
  input: 'set',
  confirmation: 'approved',
  rejection: 'rejected',
} as const;

type ChangeKind = keyof typeof VERB_OF;

const isChangeKind = (kind: string): kind is ChangeKind => {
  return kind in VERB_OF;
};

/** The latest value of a field, written by others since the first answer. */
export type TurnCaseChange = {
  node: string;
  input: string | null;
  verb: (typeof VERB_OF)[ChangeKind];
  value: unknown;
  at: Date;
  /** After the last answer; an earlier one was already in a turn's block. */
  isNew: boolean;
};

/**
 * When one of the session's answered turns started: it read its cases then,
 * so a later write is one it has not seen. Null before the first answer.
 */
const answeredTurnStart = async (args: {
  sessionDbId: number;
  turn: 'first' | 'last';
}): Promise<Date | null> => {
  const generation = await db.Generation.findOne({
    where: { sessionId: args.sessionDbId, status: 'completed' },
    attributes: ['startedAt'],
    order: [['startedAt', args.turn === 'first' ? 'ASC' : 'DESC']],
  });
  return generation?.startedAt ?? null;
};

/**
 * What changed in each case since the session's first answer and was not
 * written by the session, by the case's id. No block is kept in the
 * conversation, so a change is named on every turn after it.
 */
export const outsideCaseChanges = async (args: {
  sessionDbId: number | null;
  caseDbIds: number[];
}): Promise<Map<number, TurnCaseChange[]>> => {
  const { sessionDbId, caseDbIds } = args;
  const changes = new Map<number, TurnCaseChange[]>();
  if (sessionDbId === null || caseDbIds.length === 0) return changes;
  const [first, last] = await Promise.all([
    answeredTurnStart({ sessionDbId, turn: 'first' }),
    answeredTurnStart({ sessionDbId, turn: 'last' }),
  ]);
  if (!first || !last) return changes;

  const entries = await db.PlaybookEntry.findAll({
    where: {
      caseId: caseDbIds,
      kind: Object.keys(VERB_OF),
      createdAt: { [Op.gt]: first },
    },
    order: [['revision', 'DESC']],
  });
  const seen = new Set<string>();
  for (const entry of entries) {
    const field = JSON.stringify([entry.caseId, entry.node, entry.field]);
    if (seen.has(field) || !isChangeKind(entry.kind)) continue;
    seen.add(field);
    // The session's own later write replaced whatever others wrote before it.
    if (entry.sessionId === sessionDbId) continue;
    changes.set(entry.caseId, [
      ...(changes.get(entry.caseId) ?? []),
      {
        node: entry.node,
        input: entry.field,
        verb: VERB_OF[entry.kind],
        value: entry.value,
        at: entry.createdAt,
        isNew: entry.createdAt > last,
      },
    ]);
  }
  return changes;
};

/**
 * The changes that still hold: an answer on a decision node whose inputs moved
 * after it settles nothing, and the case asks for a new one.
 */
export const standingChanges = (args: {
  changes: TurnCaseChange[];
  views: Map<string, PlaybookNodeView>;
}): TurnCaseChange[] => {
  return args.changes.filter(({ node, verb }) => {
    const state = args.views.get(node)?.state;
    if (verb === 'approved') return state === 'done';
    if (verb === 'rejected') return state === 'rejected';
    return state !== undefined;
  });
};

/** `<` is escaped, so a stored value never closes the block it is quoted in. */
const quoted = (value: unknown): string => {
  const json = JSON.stringify(value).replaceAll('<', '\\u003c');
  return json.length > MAX_TURN_CASE_CHANGE_VALUE
    ? `${json.slice(0, MAX_TURN_CASE_CHANGE_VALUE)}… [truncated]`
    : json;
};

const NEW_CHANGES =
  'Changed outside this conversation since your last answer, by someone ' +
  'allowed to. Each one stands without being said here, and what you said ' +
  'about it before is out of date:';

const EARLIER_CHANGES =
  'Changed outside this conversation before your last answer. That is where ' +
  'you learned it, though the conversation does not show it: what you said ' +
  'from it was right, and it still stands:';

/**
 * The case's sections on its outside changes; empty when it has none. An
 * earlier change carries no value: the case holds it, and every turn pays it.
 */
export const caseChangesTexts = (args: {
  casePublicId: string;
  changes: TurnCaseChange[];
}): string[] => {
  const section = (heading: string, isNew: boolean): string[] => {
    const lines = args.changes
      .filter((change) => {
        return change.isNew === isNew;
      })
      .map(({ node, input, verb, value, at }) => {
        const what = `${args.casePublicId}/${node}${input === null ? '' : ` input ${input}`}`;
        const line = `- ${what}: ${verb} at ${at.toISOString()}`;
        return isNew ? `${line}: ${quoted(value)}` : line;
      });
    return lines.length === 0 ? [] : [[heading, ...lines].join('\n')];
  };
  return [...section(NEW_CHANGES, true), ...section(EARLIER_CHANGES, false)];
};
