import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import { paginatedList } from './pagination';
import {
  type CanAnswerDecision,
  pendingCaseDecisions,
} from './playbookCaseDecisions';
import { caseDefinition, caseStates, playbookCases } from './playbookCases';
import {
  type PlaybookCaseStatesOf,
  upstreamCaseStates,
} from './playbookCaseUpstreams';
import type { PlaybookDefinition } from './playbookDefinition';
import { nodesByKey, upstreamOf } from './playbookGraph';
import {
  type PlaybookMissingInput,
  playbookMissingInputs,
} from './playbookMissing';
import { missingInstructions } from './playbookMissingInstructions';
import { anyRequired, throughFirstRequired } from './playbookRequired';
import { servedPrincipal } from './principals';

const log = createDebug('naturali-engine:playbookCases');

type CaseStates = Awaited<ReturnType<PlaybookCaseStatesOf>>;
type MissingWaves = (PlaybookMissingInput & { case_id: string })[][];
type Definitions = Map<string, PlaybookDefinition>;

/** Wave `i` of every list, together. */
const mergeWaves = (lists: MissingWaves[]): MissingWaves => {
  const merged: MissingWaves = [];
  for (const waves of lists) {
    for (const [index, wave] of waves.entries()) {
      merged[index] = [...(merged[index] ?? []), ...wave];
    }
  }
  return merged;
};

/**
 * A case's missing inputs before `node`, and those of every bound case an
 * upstream node before it pulls from, each with the case that holds it: one
 * read lists everything to ask, and each answer is written to its own case.
 */
const missingAcrossCases = async (args: {
  states: CaseStates;
  node: string;
  definitions: Definitions;
}): Promise<MissingWaves> => {
  const { states } = args;
  args.definitions.set(states.publicId, states.definition);
  const own = playbookMissingInputs({
    definition: states.definition,
    views: states.views,
    node: args.node,
  }).map((wave) => {
    return wave.map((input) => {
      return { case_id: states.publicId, ...input };
    });
  });

  const pulls = [
    ...upstreamOf({ definition: states.definition, node: args.node }),
  ]
    .map((key) => {
      return nodesByKey({ definition: states.definition }).get(key)?.upstream;
    })
    .filter((ref) => {
      return ref !== undefined;
    });
  if (pulls.length === 0) return own;

  const bound = await upstreamCaseStates({
    caseDbId: states.caseDbId,
    statesOf: caseStates,
  });
  const upstream = await Promise.all(
    pulls.map((ref) => {
      const upstreamStates = bound.get(ref.name);
      return upstreamStates?.views.has(ref.node_id)
        ? missingAcrossCases({
            states: upstreamStates,
            node: ref.node_id,
            definitions: args.definitions,
          })
        : [];
    })
  );
  return mergeWaves([...upstream, own]);
};

/**
 * The manual inputs still to fill before `node` can be reached, in waves: an
 * agent asks for the first wave first, since only its required inputs hold the
 * next one back.
 * Each names its case: a bound upstream case's inputs are listed too. Without
 * `node`, one entry per final node: final nodes can need different inputs.
 * Beside the waves, the instructions of the cases and nodes they list.
 */
export const getPlaybookCaseMissing = async (args: {
  projectIds?: number[];
  id: string;
  node: unknown;
}) => {
  log('getPlaybookCaseMissing: id=%s node=%s', args.id, args.node);
  const row = await playbookCases.getByPublicId(args);
  const definition = await caseDefinition({ row });
  const byKey = nodesByKey({ definition });

  if (
    args.node !== undefined &&
    (typeof args.node !== 'string' || !byKey.has(args.node))
  ) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `node_id must name a node of the case's playbook version.`,
      { node_id: args.node }
    );
  }

  const states = await caseStates({ caseDbId: row.id as number });
  const missingAt = async (node: string) => {
    const definitions: Definitions = new Map();
    const waves = await missingAcrossCases({ states, node, definitions });
    const instructions = missingInstructions({
      caseId: row.publicId,
      waves,
      definitions,
    });
    return { waves, instructions };
  };
  if (typeof args.node === 'string') {
    return {
      case_id: row.publicId,
      node_id: args.node,
      ...(await missingAt(args.node)),
    };
  }

  const finals = [...byKey.values()].filter((node) => {
    return node.final;
  });
  const nodes = await Promise.all(
    finals.map(async (node) => {
      return { node_id: node.id, ...(await missingAt(node.id)) };
    })
  );
  return { case_id: row.publicId, nodes };
};

/**
 * A node a case can take now: an input to fill, or a decision to answer.
 * `required` is false when every input it lists may stay unset.
 */
type PlaybookFrontierNode = {
  case_id: string;
  node_id: string;
  required: boolean;
};

const awaitingDecision = (states: CaseStates): PlaybookFrontierNode[] => {
  return states.definition.nodes
    .filter((node) => {
      const view = states.views.get(node.id);
      return (
        node.kind === 'decision' &&
        view !== undefined &&
        view.blockedBy.length === 0 &&
        view.missing.length === 0 &&
        (view.state === 'ready' || view.state === 'stale')
      );
    })
    .map((node) => {
      return { case_id: states.publicId, node_id: node.id, required: true };
    });
};

/**
 * The one answer to what a case can take now, nothing later: toward each final
 * node, across bound upstream cases, the missing inputs of every wave through
 * the first with a required one, each once, and the decisions awaited.
 */
const caseNeeds = async (args: { caseDbId: number }) => {
  const states = await caseStates(args);
  const definitions: Definitions = new Map([
    [states.publicId, states.definition],
  ]);
  const finals = states.definition.nodes.filter((node) => {
    return node.final;
  });
  const reachable = await Promise.all(
    finals.map(async (node) => {
      return throughFirstRequired(
        await missingAcrossCases({ states, definitions, node: node.id })
      );
    })
  );
  const byField = new Map(
    reachable.flat(2).map((input) => {
      return [`${input.case_id}/${input.node_id}/${input.input}`, input];
    })
  );
  return {
    states,
    definitions,
    inputs: [...byField.values()],
    decisions: awaitingDecision(states),
  };
};

/**
 * What a case needs next, for the answer to a write: the inputs to ask, the
 * decisions awaited, and the instructions of the nodes those inputs are on. A
 * playbook's own instructions come only with the answer `opening` the case:
 * they are the same after every write.
 */
export const playbookCaseNext = async (args: {
  caseDbId: number;
  opening: boolean;
  canAnswerDecision: CanAnswerDecision;
}) => {
  const { states, definitions, inputs, decisions } = await caseNeeds(args);
  const decisionOf = await pendingCaseDecisions({
    casePublicId: states.publicId,
    canAnswerDecision: args.canAnswerDecision,
  });
  return {
    inputs,
    decisions: decisions.map(({ node_id }) => {
      return { node_id, ...decisionOf(node_id) };
    }),
    instructions: missingInstructions({
      caseId: states.publicId,
      waves: [inputs],
      definitions,
    }).filter((instruction) => {
      return args.opening || instruction.node_id !== null;
    }),
  };
};

/**
 * What a case needs next, for a turn: the nodes its inputs and decisions are
 * on. None `required` never means that the case is done: `views` says where
 * each of its own nodes stands.
 */
export const playbookCaseFrontier = async (args: {
  caseDbId: number;
}): Promise<{
  nodes: PlaybookFrontierNode[];
  definitions: Definitions;
  views: CaseStates['views'];
}> => {
  const { states, definitions, inputs, decisions } = await caseNeeds(args);
  const byNode = new Map<string, PlaybookFrontierNode[]>();
  for (const { case_id, node_id, required } of [...inputs, ...decisions]) {
    const key = `${case_id}/${node_id}`;
    const needs = byNode.get(key) ?? [];
    byNode.set(key, [...needs, { case_id, node_id, required }]);
  }
  const nodes = [...byNode.values()].map((needs) => {
    return { ...needs[0], required: anyRequired(needs) };
  });
  return { nodes, definitions, views: states.views };
};

const mapEntry = (row: InstanceType<(typeof db)['PlaybookEntry']>) => {
  return {
    id: row.publicId,
    revision: row.revision,
    node_id: row.node,
    kind: row.kind,
    input: row.field,
    value: row.value,
    basis: row.basis,
    playbook_version: row.playbookVersion,
    ...servedPrincipal({
      row,
      prefix: 'createdBy',
      wire: 'created_by_',
    }),
    on_behalf_of: row.onBehalfOf ?? null,
    generation_id: row.generation?.publicId ?? null,
    session_id: row.session?.publicId ?? null,
    created_at: row.createdAt,
  };
};

/** A case's entries, newest first: every value each field has held. */
export const listPlaybookCaseEntries = async (args: {
  projectIds?: number[];
  id: string;
  node?: string;
  limit?: number;
  cursor?: string;
}) => {
  log('listPlaybookCaseEntries: id=%s node=%s', args.id, args.node);
  const row = await playbookCases.getByPublicId(args);
  const where: Record<string, unknown> = { caseId: row.id as number };
  if (args.node !== undefined) where.node = args.node;

  return paginatedList({
    limit: args.limit,
    cursor: args.cursor,
    filters: { projectIds: args.projectIds, id: args.id, node: args.node },
    where,
    order: [['revision', 'DESC']],
    // A revision names one entry within a case.
    tiebreak: [],
    model: db.PlaybookEntry,
    query: ({ where: pageWhere, limit, order }) => {
      return db.PlaybookEntry.findAll({
        where: pageWhere,
        include: [
          { model: db.Generation, attributes: ['publicId'] },
          { model: db.Session, attributes: ['publicId'] },
        ],
        order,
        limit,
      });
    },
    map: (entry) => {
      return mapEntry(entry);
    },
  });
};
