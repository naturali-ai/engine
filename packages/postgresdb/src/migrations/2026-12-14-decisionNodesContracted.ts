import { defineMigration } from '@ttoss/postgresdb';

import {
  pendingDecisionNodes,
  rewriteDecisionNodes,
} from './2026-12-12-decisionNodes';

/**
 * contract-of: 2026-12-12-decision-nodes
 *
 * Reruns the graph, version, parked-run and SubmitHumanInput grant rewrites
 * over the rows the previous release wrote while the expand deployed.
 */
export const decisionNodesContracted = defineMigration({
  name: '2026-12-14-decision-nodes-contracted',
  description:
    'Reruns the decision-node rewrite of graphs, versions, parked runs and SubmitHumanInput grants.',
  isApplied: async (context) => {
    return (await pendingDecisionNodes(context)) === 0;
  },
  up: async (context) => {
    await rewriteDecisionNodes(context);
  },
});
