import { DomainError } from '../errors';
import type { PendingCaseDecision } from './playbookCaseDecisions';
import type { PlaybookDefinition, PlaybookNode } from './playbookDefinition';
import { endNodes, nodesByKey } from './playbookGraph';
import type { PlaybookNodeRun } from './playbookNodeRuns';
import {
  type PlaybookCaseSnapshot,
  type PlaybookNodeView,
  samePlaybookBasis,
} from './playbookState';

/** What a call answers: the whole case, or the nodes to tell of and `next`. */
export type PlaybookCaseView = 'case' | 'changes';

/** Everything a case answer reads of its nodes, from one read of the case. */
export type PlaybookCaseNodesRead = {
  definition: PlaybookDefinition;
  snapshot: PlaybookCaseSnapshot;
  views: Map<string, PlaybookNodeView>;
};

/**
 * The part of a case an answer holds. `values: false` leaves every value out;
 * `inputs` keeps only those inputs, and no output.
 */
export type PlaybookCaseSelection = {
  nodes: ReadonlySet<string>;
  inputs?: ReadonlySet<string>;
  values: boolean;
};

export type SelectPlaybookCaseNodes = (
  read: PlaybookCaseNodesRead
) => PlaybookCaseSelection;

/** Kinds whose output is made of the node's own inputs. */
const ECHOING_KINDS: ReadonlySet<PlaybookNode['kind']> = new Set([
  'collect',
  'decision',
]);

const wholeInputs = (args: { node: PlaybookNode; view: PlaybookNodeView }) => {
  return args.node.inputs.map((input) => {
    return {
      name: input.name,
      value: args.view.values[input.name] ?? null,
      revision: args.view.basis[input.name]?.revision ?? null,
    };
  });
};

/** A value is given where it is written: an input reading it names its source. */
const selectedInputs = (args: {
  node: PlaybookNode;
  view: PlaybookNodeView;
  selection: PlaybookCaseSelection;
}) => {
  const { node, view, selection } = args;
  return node.inputs
    .filter((input) => {
      return selection.inputs?.has(input.name) ?? true;
    })
    .map((input) => {
      return {
        name: input.name,
        ...(input.source !== 'manual' && { source: input.source }),
        ...(input.source === 'manual' &&
          selection.values && { value: view.values[input.name] ?? null }),
        revision: view.basis[input.name]?.revision ?? null,
      };
    });
};

const selectedOutput = (args: {
  node: PlaybookNode;
  output: PlaybookCaseSnapshot[string]['output'];
  selection: PlaybookCaseSelection;
}) => {
  const { node, output, selection } = args;
  if (selection.inputs) return {};
  if (!output) return { output: null };
  return {
    output: {
      ...(selection.values &&
        !ECHOING_KINDS.has(node.kind) && { value: output.value }),
      revision: output.revision,
    },
  };
};

/** A case's nodes on the wire: all of them whole, or the part selected. */
export const mapPlaybookCaseNodes = (
  args: PlaybookCaseNodesRead & {
    runs: Map<string, PlaybookNodeRun>;
    decisionOf: (node: string) => PendingCaseDecision;
    selection?: PlaybookCaseSelection;
  }
) => {
  const { selection } = args;
  // One view per node, in definition order.
  const views = [...args.views.values()];

  return args.definition.nodes.flatMap((node, index) => {
    if (selection && !selection.nodes.has(node.id)) return [];
    const view = views[index];
    const output = args.snapshot[node.id]?.output;

    return [
      {
        id: node.id,
        state: view.state,
        missing: view.missing,
        blocked_by: view.blockedBy,
        run: args.runs.get(node.id) ?? null,
        ...args.decisionOf(node.id),
        ...(selection
          ? {
              inputs: selectedInputs({ node, view, selection }),
              ...selectedOutput({ node, output, selection }),
            }
          : {
              inputs: wholeInputs({ node, view }),
              output: output
                ? { value: output.value, revision: output.revision }
                : null,
            }),
      },
    ];
  });
};

const unknownName = (args: {
  parameter: 'node_id' | 'input';
  message: string;
  value: string;
}): DomainError => {
  return new DomainError('VALIDATION_FAILED', args.message, {
    [args.parameter]: args.value,
  });
};

/**
 * The nodes a read names, and of them only the inputs it names; undefined when
 * it names none, which reads the whole case. An unknown name is refused.
 */
export const readCaseSelection = (args: {
  nodeIds?: string[];
  inputs?: string[];
}): SelectPlaybookCaseNodes | undefined => {
  const { nodeIds, inputs } = args;
  if (!nodeIds) {
    if (!inputs) return undefined;
    throw new DomainError(
      'VALIDATION_FAILED',
      '`input` names inputs of the nodes in `node_id`, which is missing.',
      { parameter: 'node_id' }
    );
  }
  return ({ definition }) => {
    const byKey = nodesByKey({ definition });
    const declared = new Set<string>();
    for (const id of nodeIds) {
      const node = byKey.get(id);
      if (!node) {
        throw unknownName({
          parameter: 'node_id',
          message: `node_id '${id}' names no node of the case's playbook version.`,
          value: id,
        });
      }
      for (const input of node.inputs) declared.add(input.name);
    }
    for (const name of inputs ?? []) {
      if (!declared.has(name)) {
        throw unknownName({
          parameter: 'input',
          message: `input '${name}' is on none of the nodes in \`node_id\`.`,
          value: name,
        });
      }
    }
    return {
      nodes: new Set(nodeIds),
      ...(inputs && { inputs: new Set(inputs) }),
      values: true,
    };
  };
};

/**
 * The nodes a write left different from `before`: those it wrote, and those
 * whose state, inputs or output moved. No value, since the writer has its own.
 */
export const changedCaseNodes = (args: {
  before: Pick<PlaybookCaseNodesRead, 'snapshot' | 'views'>;
  written: string[];
}): SelectPlaybookCaseNodes => {
  const { before } = args;
  const written = new Set(args.written);
  return ({ snapshot, views }) => {
    const changed = [...views].filter(([id, view]) => {
      const was = before.views.get(id);
      return (
        written.has(id) ||
        was?.state !== view.state ||
        !samePlaybookBasis({ left: was.basis, right: view.basis }) ||
        before.snapshot[id]?.output?.revision !== snapshot[id]?.output?.revision
      );
    });
    return {
      nodes: new Set(
        changed.map(([id]) => {
          return id;
        })
      ),
      values: false,
    };
  };
};

/** Unfinished, and not merely behind another node or an input of the case. */
const holdsCase = (args: {
  view: PlaybookNodeView;
  views: PlaybookCaseNodesRead['views'];
}): boolean => {
  const { state, missing, blockedBy } = args.view;
  if (state === 'done') return false;
  if (state !== 'blocked') return true;
  return (
    missing.length === 0 &&
    !blockedBy.some((id) => {
      return args.views.has(id);
    })
  );
};

/**
 * Where a case stands, for an answer that opens it: the nodes it ends at, and
 * those holding it, such as one running, failed or awaiting a decision.
 */
export const standingCaseNodes: SelectPlaybookCaseNodes = ({
  definition,
  views,
}) => {
  const holding = [...views].filter(([, view]) => {
    return holdsCase({ view, views });
  });
  return {
    nodes: new Set([
      ...endNodes({ definition }).map((node) => {
        return node.id;
      }),
      ...holding.map(([id]) => {
        return id;
      }),
    ]),
    values: false,
  };
};
