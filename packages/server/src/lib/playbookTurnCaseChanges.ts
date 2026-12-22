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

/** The latest value of a field that others wrote since the last answer. */
export type TurnCaseChange = {
  node: string;
  input: string | null;
  verb: (typeof VERB_OF)[ChangeKind];
  value: unknown;
  at: Date;
};

/**
 * When the session's last answered turn started: that turn read its cases
 * then, so a later write is one the conversation has not seen. Null before
 * the first answer.
 */
const lastAnsweredTurn = async (sessionDbId: number): Promise<Date | null> => {
  const generation = await db.Generation.findOne({
    where: { sessionId: sessionDbId, status: 'completed' },
    attributes: ['startedAt'],
    order: [['startedAt', 'DESC']],
  });
  return generation?.startedAt ?? null;
};

/**
 * What changed in each case since the session's last answer and was not
 * written by the session, by the case's id.
 */
export const outsideCaseChanges = async (args: {
  sessionDbId: number | null;
  caseDbIds: number[];
}): Promise<Map<number, TurnCaseChange[]>> => {
  const { sessionDbId, caseDbIds } = args;
  const changes = new Map<number, TurnCaseChange[]>();
  if (sessionDbId === null || caseDbIds.length === 0) return changes;
  const since = await lastAnsweredTurn(sessionDbId);
  if (!since) return changes;

  const entries = await db.PlaybookEntry.findAll({
    where: {
      caseId: caseDbIds,
      kind: Object.keys(VERB_OF),
      createdAt: { [Op.gt]: since },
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

/** The case's section on its outside changes; null when it has none. */
export const caseChangesText = (args: {
  casePublicId: string;
  changes: TurnCaseChange[];
}): string | null => {
  if (args.changes.length === 0) return null;
  const lines = args.changes.map(({ node, input, verb, value, at }) => {
    const what = `${args.casePublicId}/${node}${input === null ? '' : ` input ${input}`}`;
    return `- ${what}: ${verb} at ${at.toISOString()}: ${quoted(value)}`;
  });
  return [
    'Changed outside this conversation since your last answer, by someone ' +
      'allowed to. Each one stands without being said here, and what you said ' +
      'about it before is out of date:',
    ...lines,
  ].join('\n');
};
