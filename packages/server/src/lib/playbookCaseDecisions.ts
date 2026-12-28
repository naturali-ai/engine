import { createHash } from 'node:crypto';

import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import type { Transaction } from './dbTransaction';
import { approvalDecisionRow } from './decisionApprovals';
import { announceDecision } from './decisionRecord';
import type { SourcedDecision } from './decisionSelfAnswer';
import { cancelPending, insertDecision } from './decisionWrites';
import type { PlaybookDefinition, PlaybookNode } from './playbookDefinition';
import type { PlaybookBasis, PlaybookNodeView } from './playbookState';

const log = createDebug('naturali-engine:playbookCases');

/**
 * The decision a playbook `decision` node opens once its inputs are complete:
 * one `approval` question about the inputs it froze, answered by a person.
 * Its `dedup_key` names the case, the node and the revisions read, so a
 * change to any input names another key: the pending decision is cancelled
 * and one opens on the new inputs.
 */
export const PLAYBOOK_DECISION_SOURCE = 'playbook_case';

/** The key of a decision on `node` reading exactly `basis`. */
export const playbookDecisionKey = (args: {
  casePublicId: string;
  node: string;
  basis: PlaybookBasis;
}): string => {
  const reads = Object.keys(args.basis)
    .sort()
    .map((name) => {
      return [name, args.basis[name].from, args.basis[name].revision];
    });
  const digest = createHash('sha256')
    .update(JSON.stringify(reads))
    .digest('hex')
    .slice(0, 32);
  return `playbook_case:${args.casePublicId}:${args.node}:${digest}`;
};

/** A decision node whose inputs are complete and that no answer settled yet. */
export const awaitsDecision = (args: {
  node: PlaybookNode;
  view: PlaybookNodeView;
}): boolean => {
  const { node, view } = args;
  return (
    node.kind === 'decision' &&
    view.missing.length === 0 &&
    view.blockedBy.length === 0 &&
    (view.state === 'ready' || view.state === 'stale')
  );
};

type CaseRef = { publicId: string; projectId: number };

const pendingOf = (args: {
  casePublicId: string;
  transaction?: Transaction;
}) => {
  return db.Decision.findAll({
    where: {
      sourceType: PLAYBOOK_DECISION_SOURCE,
      sourceId: args.casePublicId,
      status: 'pending',
    },
    attributes: ['id', 'publicId', 'sourceNode', 'dedupKey'],
    transaction: args.transaction,
  });
};

/** Whether a decision on this key already stands: pending, answered or expired. */
const keyStands = async (args: {
  projectId: number;
  key: string;
  transaction: Transaction;
}): Promise<boolean> => {
  const found = await db.Decision.findOne({
    where: {
      projectId: args.projectId,
      dedupKey: args.key,
      status: { [Op.ne]: 'cancelled' },
    },
    attributes: ['id'],
    transaction: args.transaction,
  });
  return found !== null;
};

type CaseDecisionNodes = {
  row: CaseRef;
  definition: PlaybookDefinition;
  views: Map<string, PlaybookNodeView>;
  transaction: Transaction;
};

/** The key of the decision each node awaiting one is to have, by node id. */
const wantedDecisions = (
  args: Omit<CaseDecisionNodes, 'transaction'>
): Map<string, string> => {
  const wanted = new Map<string, string>();
  for (const node of args.definition.nodes) {
    const view = args.views.get(node.id);
    if (!view || !awaitsDecision({ node, view })) continue;
    wanted.set(
      node.id,
      playbookDecisionKey({
        casePublicId: args.row.publicId,
        node: node.id,
        basis: view.basis,
      })
    );
  }
  return wanted;
};

/**
 * Whether every node awaiting a decision has had one opened on its inputs. A
 * cancelled one counts: nothing opens another until the case advances.
 */
export const decisionsOpened = async (
  args: CaseDecisionNodes
): Promise<boolean> => {
  const keys = [...wantedDecisions(args).values()];
  if (keys.length === 0) return true;
  const opened = await db.Decision.findAll({
    where: { projectId: args.row.projectId, dedupKey: keys },
    attributes: ['dedupKey'],
    transaction: args.transaction,
  });
  return keys.every((key) => {
    return opened.some((decision) => {
      return decision.dedupKey === key;
    });
  });
};

/**
 * Brings the case's decisions in line with its decision nodes, under the
 * case's lock: cancels each pending decision whose node no longer awaits one
 * on the inputs it froze, and opens one for each node awaiting one. Answers
 * the ids it moved, to announce once the transaction commits.
 */
export const reconcileDecisionNodes = async (
  args: CaseDecisionNodes
): Promise<number[]> => {
  const { row, transaction } = args;
  const wanted = wantedDecisions(args);

  const pending = await pendingOf({ casePublicId: row.publicId, transaction });
  const stale = pending.filter((decision) => {
    return (
      !decision.sourceNode ||
      wanted.get(decision.sourceNode) !== decision.dedupKey
    );
  });
  const moved = await cancelPending({
    decisionDbIds: stale.map((decision) => {
      return decision.id as number;
    }),
    transaction,
  });

  for (const node of args.definition.nodes) {
    const key = wanted.get(node.id);
    if (!key) continue;
    if (await keyStands({ projectId: row.projectId, key, transaction })) {
      continue;
    }
    const created = await insertDecision({
      values: approvalDecisionRow({
        projectId: row.projectId,
        source: {
          type: PLAYBOOK_DECISION_SOURCE,
          id: row.publicId,
          node: node.id,
        },
        proposedAction: null,
        input: args.views.get(node.id)!.values,
        expiresInSeconds: node.expires_in ?? null,
        dedupKey: key,
      }),
      transaction,
    });
    moved.push(created.id as number);
  }
  log('reconcileDecisionNodes: case=%s moved=%d', row.publicId, moved.length);
  return moved;
};

/** Resumes what waits on each decision a committed reconcile moved. */
export const announceDecisions = async (args: {
  decisionDbIds: number[];
}): Promise<void> => {
  for (const decisionDbId of args.decisionDbIds) {
    await announceDecision({ decisionDbId });
  }
};

/** Whether the caller may answer a decision (`rest/v1/decisionAccess.ts`). */
export type CanAnswerDecision = (decision: SourcedDecision) => Promise<boolean>;

/** A node's pending decision on the wire, always with who may answer it. */
export type PendingCaseDecision =
  | { decision_id: string; decision_answerable: boolean }
  | { decision_id: null; decision_answerable: null };

/** Reads the pending decision of each decision node, by node id. */
export const pendingCaseDecisions = async (args: {
  casePublicId: string;
  canAnswerDecision: CanAnswerDecision;
}): Promise<(node: string) => PendingCaseDecision> => {
  const source = { type: PLAYBOOK_DECISION_SOURCE, id: args.casePublicId };
  const byNode = new Map<string, PendingCaseDecision>();
  for (const { publicId, sourceNode } of await pendingOf(args)) {
    if (!sourceNode) continue;
    byNode.set(sourceNode, {
      decision_id: publicId,
      decision_answerable: await args.canAnswerDecision({
        id: publicId,
        source,
      }),
    });
  }
  return (node) => {
    return byNode.get(node) ?? { decision_id: null, decision_answerable: null };
  };
};

/** Cancels the pending decisions of a case being deleted. */
export const cancelCaseDecisions = async (args: {
  casePublicId: string;
  transaction: Transaction;
}): Promise<number[]> => {
  const pending = await pendingOf(args);
  return cancelPending({
    decisionDbIds: pending.map((decision) => {
      return decision.id as number;
    }),
    transaction: args.transaction,
  });
};
