import createDebug from 'debug';

import { DomainError } from '../errors';
import { hasConditionRoute } from './orchestrationGraph';
import type { OrchestrationEdge } from './orchestrations';

const log = createDebug('naturali-engine:orchestrations');

// Each refusal a decision can end in, and the code a run fails under when no
// edge from the node handles it. A label missing here never fails.
const REFUSAL_CODES = {
  rejected: 'ORCHESTRATION_DECISION_REJECTED',
  expired: 'ORCHESTRATION_DECISION_EXPIRED',
} as const;

const isRefusal = (label: string): label is keyof typeof REFUSAL_CODES => {
  return label in REFUSAL_CODES;
};

/**
 * The failure a run settles with when a node's decision (a `decision` node or
 * a class-C `tool` node) is rejected or expires and no `condition` edge from
 * it names that outcome. `null` otherwise, so the run carries on.
 */
export const unhandledRefusal = (args: {
  nodeId: string;
  decision: string;
  decisionId: string | null;
  edges: OrchestrationEdge[];
}): DomainError | null => {
  if (!isRefusal(args.decision)) return null;
  if (
    hasConditionRoute({
      nodeId: args.nodeId,
      label: args.decision,
      edges: args.edges,
    })
  ) {
    return null;
  }
  log(
    'unhandledRefusal: node=%s decision=%s decisionId=%s',
    args.nodeId,
    args.decision,
    args.decisionId
  );
  return new DomainError(
    REFUSAL_CODES[args.decision],
    `The decision for node '${args.nodeId}' was ${args.decision}, and no '${args.decision}' edge leaves the node.`,
    { decision_id: args.decisionId, node_id: args.nodeId }
  );
};
