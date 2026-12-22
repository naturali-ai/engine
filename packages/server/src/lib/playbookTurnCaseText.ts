import type { playbookCaseFrontier } from './playbookCaseReads';
import type { PlaybookCaseRow } from './playbookCaseStore';
import { missingInstructions } from './playbookMissingInstructions';
import type { PlaybookNodeView } from './playbookState';
import {
  caseChangesText,
  type TurnCaseChange,
} from './playbookTurnCaseChanges';

/** At most this many characters of case instructions a turn injects. */
export const MAX_TURN_CASE_INSTRUCTIONS = 20_000;

/**
 * A case a turn works on, with what it needs now, its nodes' states and what
 * others changed in it since the session's last answer.
 */
export type TurnCase = {
  row: PlaybookCaseRow;
  changes: TurnCaseChange[];
} & Awaited<ReturnType<typeof playbookCaseFrontier>>;

const nodeStanding = (view: PlaybookNodeView): string => {
  const why = [
    ...(view.missing.length > 0 ? [`missing ${view.missing.join(', ')}`] : []),
    ...(view.blockedBy.length > 0
      ? [`waits on ${view.blockedBy.join(', ')}`]
      : []),
  ];
  return why.length === 0 ? view.state : `${view.state}: ${why.join('; ')}`;
};

/**
 * Whether the case reached its end: every final node `done`, or every node
 * when its playbook marks none final.
 */
const isFinished = ({ row, definitions, views }: TurnCase): boolean => {
  const nodes = definitions.get(row.publicId)?.nodes ?? [];
  const finals = nodes.filter((node) => {
    return node.final;
  });
  return (finals.length > 0 ? finals : nodes).every((node) => {
    return views.get(node.id)?.state === 'done';
  });
};

/** Where a case with no frontier stands: asking for nothing is not being done. */
const standing = (turnCase: TurnCase): string => {
  const { row, views } = turnCase;
  const done: string[] = [];
  const notDone: string[] = [];
  for (const [nodeId, view] of views) {
    const name = `${row.publicId}/${nodeId}`;
    if (view.state === 'done') done.push(name);
    else notDone.push(`${name} (${nodeStanding(view)})`);
  }
  return [
    isFinished(turnCase)
      ? 'is finished: nothing is missing.'
      : 'has no final node waiting on an input or an answer, but is not finished.',
    ...(notDone.length > 0 ? [`Not done: ${notDone.join(', ')}.`] : []),
    ...(done.length > 0 ? [`Done: ${done.join(', ')}.`] : []),
    ...(row.pauseRequestedAt ? ['The case is paused: no node runs.'] : []),
  ].join(' ');
};

const headline = (turnCase: TurnCase): string => {
  const { nodes } = turnCase;
  if (nodes.length === 0) return standing(turnCase);
  const next = nodes.map((node) => {
    return `${node.case_id}/${node.node_id}`;
  });
  return `needs now: ${next.join(', ')}`;
};

/**
 * The cases with something to ask first, each group in the order it came: the
 * cut at `MAX_TURN_CASE_INSTRUCTIONS` takes from the ones that ask nothing.
 */
export const askingFirst = (cases: TurnCase[]): TurnCase[] => {
  const asks = ({ nodes }: TurnCase): boolean => {
    return nodes.length > 0;
  };
  return [
    ...cases.filter(asks),
    ...cases.filter((turnCase) => {
      return !asks(turnCase);
    }),
  ];
};

/** The turn's `<playbook_cases>` block; null when it works on no case. */
export const turnCasesText = (cases: TurnCase[]): string | null => {
  if (cases.length === 0) return null;
  const sections = cases.map((turnCase) => {
    const { row, nodes, definitions } = turnCase;
    const changes = caseChangesText({
      casePublicId: row.publicId,
      changes: turnCase.changes,
    });
    const lines = missingInstructions({
      caseId: row.publicId,
      waves: [nodes],
      definitions,
    }).map((instruction) => {
      const where = instruction.node_id
        ? `node ${instruction.node_id}`
        : 'playbook';
      return `[${instruction.case_id} ${where}]\n${instruction.text}`;
    });
    return [
      `Case ${row.publicId} (playbook ${row.playbook.name}, playbook_id ${row.playbook.publicId}, subject ${row.subject}) ${headline(turnCase)}`,
      ...(changes === null ? [] : [changes]),
      ...lines,
    ].join('\n\n');
  });
  const text =
    'The playbook cases this conversation works on, what each needs now, ' +
    'and the instructions to follow while you work on them:\n\n' +
    `<playbook_cases>\n${sections.join('\n\n')}\n</playbook_cases>`;
  return text.length > MAX_TURN_CASE_INSTRUCTIONS
    ? `${text.slice(0, MAX_TURN_CASE_INSTRUCTIONS)}\n[truncated]`
    : text;
};
