/**
 * A stored definition with each `confirm` node read as the `decision` node it
 * is: the previous release writes `confirm` while this one deploys.
 * expand-contract: 2026-12-12-playbook-decision-nodes
 */
export const withDecisionNodes = <T>(definition: T): T => {
  if (typeof definition !== 'object' || definition === null) return definition;
  if (!('nodes' in definition) || !Array.isArray(definition.nodes)) {
    return definition;
  }
  const nodes: unknown[] = definition.nodes;
  const confirm = (node: unknown): node is { kind: 'confirm' } => {
    return (
      typeof node === 'object' &&
      node !== null &&
      'kind' in node &&
      node.kind === 'confirm'
    );
  };
  if (!nodes.some(confirm)) return definition;
  return {
    ...definition,
    nodes: nodes.map((node) => {
      return confirm(node) ? { ...node, kind: 'decision' } : node;
    }),
  };
};
