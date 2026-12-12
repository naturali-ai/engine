import { isPlainObject } from './plainObject';
import { agentReferences, toolReferences } from './resourceReferences';
import { serverSideToolValidationProblem } from './serverSideToolValidation';
import type { ValidationProblem } from './validationProblems';
import { throwValidationProblems } from './validationProblems';
import { type CarriedAction, startOf } from './writerRule';

/** The node fields that name another resource; structural, so this module needs no graph types. */
type ReferencingNode = {
  type: string;
  toolId?: string | null;
  agentId?: string | null;
  operationId?: string | null;
  orchestrationId?: string | null;
  deciderId?: string | null;
  answerer?: unknown;
  proposedAction?: { toolId?: string } | null;
};

const TOOL_REFERENCING_TYPES = new Set(['tool', 'poll']);

type NodeReferences = {
  agentId?: string;
  toolIds: string[];
  deciderId?: string;
};

/** A decision node names its proposal's tool, its answerer and its decider. */
const decisionReferencesOf = (node: ReferencingNode): NodeReferences => {
  const answerer = isPlainObject(node.answerer) ? node.answerer : {};
  const answererId = typeof answerer.id === 'string' ? answerer.id : undefined;
  const toolIds = [
    ...(node.proposedAction?.toolId ? [node.proposedAction.toolId] : []),
    ...(answerer.type === 'tool' && answererId ? [answererId] : []),
  ];
  return {
    agentId: answerer.type === 'agent' ? answererId : undefined,
    toolIds,
    deciderId: node.deciderId ?? undefined,
  };
};

/** The resources a node names: its own, or a decision node's. */
const referencesOf = (node: ReferencingNode): NodeReferences => {
  if (node.type === 'agent') {
    return { agentId: node.agentId ?? undefined, toolIds: [] };
  }
  if (TOOL_REFERENCING_TYPES.has(node.type)) {
    return { toolIds: node.toolId ? [node.toolId] : [] };
  }
  return node.type === 'decision'
    ? decisionReferencesOf(node)
    : { toolIds: [] };
};

/**
 * What a run of the graph starts: each node's agent, tool, decider and child
 * orchestration, a decision node's answerer and proposed tool included.
 */
export const nodeStarts = (nodes: ReferencingNode[]): CarriedAction[] => {
  return nodes.flatMap((node) => {
    const { agentId, toolIds, deciderId } = referencesOf(node);
    const starts: CarriedAction[] = [];
    if (agentId) starts.push(startOf({ type: 'agent', id: agentId }));
    for (const id of toolIds) starts.push(startOf({ type: 'tool', id }));
    if (deciderId) starts.push(startOf({ type: 'decider', id: deciderId }));
    if (node.orchestrationId) {
      starts.push(startOf({ type: 'orchestration', id: node.orchestrationId }));
    }
    return starts;
  });
};

/**
 * Refuses a node naming a tool or agent outside `projectId`, the
 * orchestration's own project, where every run of it resolves them, and a
 * node calling a tool no server-side caller can run.
 */
export const assertNodeReferencesInProject = async (args: {
  nodes: ReferencingNode[];
  projectId: number;
}): Promise<void> => {
  const references = args.nodes.map(referencesOf);
  const toolIds = references.flatMap((reference) => {
    return reference.toolIds;
  });
  const agentIds = references.flatMap((reference) => {
    return reference.agentId ? [reference.agentId] : [];
  });
  const tools = await toolReferences.requireMany({
    ids: toolIds,
    projectId: args.projectId,
    reach: 'shares',
  });
  await agentReferences.requireMany({
    ids: agentIds,
    projectId: args.projectId,
    reach: 'shares',
  });

  const problems = args.nodes.flatMap((node, index): ValidationProblem[] => {
    const tool = node.toolId ? tools.get(node.toolId) : undefined;
    if (!tool || !TOOL_REFERENCING_TYPES.has(node.type)) return [];
    const problem = serverSideToolValidationProblem({
      tool,
      action: node.operationId,
      toolPath: `nodes[${index}].tool_id`,
      actionPath: `nodes[${index}].operation_id`,
    });
    return problem ? [problem] : [];
  });
  if (problems.length === 0) return;
  throwValidationProblems({
    code: 'ORCHESTRATION_VALIDATION_FAILED',
    subject: 'Orchestration',
    problems,
    warnings: [],
  });
};
