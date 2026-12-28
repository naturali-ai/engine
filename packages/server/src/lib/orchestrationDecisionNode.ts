import { DomainError } from '../errors';
import { parseExpiresIn } from './deciderEscalation';
import {
  DECIDER_USAGE_SOURCE,
  parseDeciderQuestions,
} from './deciderQuestions';
import {
  createDecision,
  createInlineDecision,
  type MappedDecision,
} from './decisions';
import { applyInputMapping, evaluateLogic } from './jsonLogicMapping';
import type {
  ApprovalNodeSpec,
  NodeExecutionResult,
} from './orchestrationNodeTypes';
import type { OrchestrationNode } from './orchestrations';
import { isPlainObject } from './plainObject';
import type { ValidationProblem } from './validationProblems';
import type { WorkAuthority } from './workAuthority';

/**
 * The `decision` node: it opens a decision on a decider, on inline questions
 * with an answerer, or on a proposed tool call a person approves, and its
 * output is the decision's `answers_by_name`. A machine's settled decision
 * continues the run; a pending one parks it until the answer or expiry.
 */

const VARIANT_FIELDS = ['decider_id', 'questions', 'proposed_action'] as const;

/** Fields only a `proposed_action` decision reads. */
const APPROVAL_ONLY_FIELDS = [
  ['instructions', 'instructions'],
  ['reasoning', 'reasoning'],
  ['evidence', 'evidence'],
  ['predictedImpact', 'predicted_impact'],
] as const;

const MACHINE_ANSWERERS = new Set(['agent', 'tool']);

const issue = (path: string, message: string): ValidationProblem => {
  return { code: 'INVALID_DECISION_NODE', path, message };
};

const variantsOf = (node: OrchestrationNode): string[] => {
  const present = [node.deciderId, node.questions, node.proposedAction];
  return VARIANT_FIELDS.filter((_, index) => {
    return present[index] !== undefined && present[index] !== null;
  });
};

const answererIssues = (args: {
  node: OrchestrationNode;
  basePath: string;
}): ValidationProblem[] => {
  const { node, basePath } = args;
  const path = `${basePath}.answerer`;
  if (node.questions === undefined) {
    return node.answerer === undefined
      ? []
      : [issue(path, `answerer is read only beside questions.`)];
  }
  const { answerer } = node;
  if (!isPlainObject(answerer)) {
    return [issue(path, `questions need an answerer.`)];
  }
  if (answerer.type === 'person') {
    return answerer.id === undefined
      ? []
      : [issue(`${path}.id`, `a person answerer takes no id.`)];
  }
  if (!MACHINE_ANSWERERS.has(String(answerer.type))) {
    return [
      issue(`${path}.type`, `answerer.type must be person, agent or tool.`),
    ];
  }
  const problems: ValidationProblem[] = [];
  if (typeof answerer.id !== 'string' || answerer.id === '') {
    problems.push(
      issue(`${path}.id`, `an ${String(answerer.type)} answerer needs an id.`)
    );
  }
  if (node.expiresIn !== undefined) {
    problems.push(
      issue(
        `${basePath}.expires_in`,
        'expires_in sets how long a person has to answer; a machine answerer takes none.'
      )
    );
  }
  return problems;
};

const questionIssues = (args: {
  node: OrchestrationNode;
  basePath: string;
}): ValidationProblem[] => {
  if (args.node.questions === undefined) return [];
  try {
    parseDeciderQuestions(args.node.questions, { approval: 'refused' });
    return [];
  } catch (error) {
    return [
      issue(
        `${args.basePath}.questions`,
        error instanceof DomainError ? error.message : 'questions are invalid.'
      ),
    ];
  }
};

const proposedActionIssues = (args: {
  node: OrchestrationNode;
  basePath: string;
}): ValidationProblem[] => {
  const { node, basePath } = args;
  const path = `${basePath}.proposed_action`;
  if (node.proposedAction === undefined) {
    return APPROVAL_ONLY_FIELDS.flatMap(([field, wire]) => {
      return node[field] === undefined
        ? []
        : [
            issue(
              `${basePath}.${wire}`,
              `${wire} is read only beside proposed_action.`
            ),
          ];
    });
  }
  const { proposedAction } = node;
  const problems: ValidationProblem[] = [];
  if (!isPlainObject(proposedAction)) {
    return [issue(path, 'proposed_action must be an object.')];
  }
  if (
    typeof proposedAction.toolId !== 'string' ||
    proposedAction.toolId === ''
  ) {
    problems.push(issue(`${path}.tool_id`, 'proposed_action needs a tool_id.'));
  }
  if (
    proposedAction.arguments !== undefined &&
    !isPlainObject(proposedAction.arguments)
  ) {
    problems.push(issue(`${path}.arguments`, 'arguments must be an object.'));
  }
  return problems;
};

const expiryIssues = (args: {
  node: OrchestrationNode;
  basePath: string;
}): ValidationProblem[] => {
  const path = `${args.basePath}.expires_in`;
  try {
    parseExpiresIn({ value: args.node.expiresIn, path });
    return [];
  } catch (error) {
    return [issue(path, error instanceof DomainError ? error.message : '')];
  }
};

/** Every way a `decision` node's fields do not form exactly one decision. */
export const decisionNodeShapeIssues = (args: {
  node: OrchestrationNode;
  basePath: string;
}): ValidationProblem[] => {
  const { node, basePath } = args;
  const variants = variantsOf(node);
  if (variants.length !== 1) {
    return [
      issue(
        basePath,
        `decision node '${node.id}' takes exactly one of decider_id, questions or proposed_action${
          variants.length > 1 ? `; it holds ${variants.join(', ')}` : ''
        }.`
      ),
    ];
  }
  return [
    ...questionIssues(args),
    ...answererIssues(args),
    ...proposedActionIssues(args),
    ...expiryIssues(args),
  ];
};

/** Types a graph may not name, each with the node that waits the same way. */
export const REFUSED_NODE_TYPES: Record<string, string> = {
  human: "a 'decision' node with one 'value' question and a person answerer",
  approval: "a 'decision' node with 'proposed_action'",
  webhook:
    "a 'decision' node with one 'value' question, answered through POST /decisions/{decision_id}/answer",
};

const asStringOrNull = (value: unknown): string | null => {
  return value === null || value === undefined ? null : String(value);
};

const asObjectOrNull = (value: unknown): object | null => {
  return isPlainObject(value) ? value : null;
};

const resolved = (value: unknown, state: Record<string, unknown>) => {
  return value === undefined ? undefined : evaluateLogic(value, state);
};

/** The proposal a person approves, frozen from run state. */
const approvalRequest = (args: {
  node: OrchestrationNode;
  state: Record<string, unknown>;
}): NodeExecutionResult => {
  const { node, state } = args;
  const proposed = node.proposedAction!;
  const approvalSpec: ApprovalNodeSpec = {
    toolId: proposed.toolId,
    action: proposed.action,
    arguments: applyInputMapping(proposed.arguments, state),
    instructions: node.instructions ?? null,
    reasoning: asStringOrNull(resolved(node.reasoning, state)),
    evidence: asObjectOrNull(resolved(node.evidence, state)),
    predictedImpact: asStringOrNull(resolved(node.predictedImpact, state)),
    expiresInSeconds: parseExpiresIn({
      value: node.expiresIn,
      path: 'expires_in',
    }),
  };
  return {
    kind: 'requires_action',
    type: 'decision',
    nodeId: node.id,
    approvalSpec,
  };
};

type DecisionNodeArgs = {
  node: OrchestrationNode;
  state: Record<string, unknown>;
  projectId: number;
  projectIds: number[];
  runPublicId: string;
  authority: WorkAuthority | null;
};

/** Opens the node's decider or inline decision, waiting on a machine. */
const openDecision = (args: DecisionNodeArgs): Promise<MappedDecision> => {
  const { node } = args;
  const common = {
    input: resolved(node.input, args.state) ?? {},
    wait: true,
    onStepRefusal: 'raise' as const,
    expiresIn: node.expiresIn,
    authority: args.authority,
    source: DECIDER_USAGE_SOURCE,
    origin: {
      type: 'orchestration_run' as const,
      id: args.runPublicId,
      node: node.id,
    },
  };
  return node.deciderId
    ? createDecision({
        ...common,
        projectIds: args.projectIds,
        deciderId: node.deciderId,
        personAnswers: 'wait',
        caller: undefined,
      })
    : createInlineDecision({
        ...common,
        projectId: args.projectId,
        answerer: node.answerer,
        questions: node.questions,
      });
};

/** A failed decision fails the node, under the decision's own code. */
const failureOf = (args: {
  decision: MappedDecision;
  node: OrchestrationNode;
}): DomainError => {
  const { decision } = args;
  const error = (decision.error ?? {}) as { code?: string; message?: string };
  return new DomainError(
    'ORCHESTRATION_NODE_FAILED',
    error.message ?? `Decision '${decision.id}' failed.`,
    { decision_id: decision.id, node_id: args.node.id },
    error.code ? { relayed: { code: error.code, httpStatus: 422 } } : undefined
  );
};

export const executeDecisionNode = async (
  args: DecisionNodeArgs
): Promise<NodeExecutionResult> => {
  const { node, state } = args;
  if (node.proposedAction) return approvalRequest({ node, state });

  const decision = await openDecision(args);
  if (decision.status === 'completed') {
    return { kind: 'artifact', artifact: decision.answers_by_name ?? {} };
  }
  if (decision.status !== 'pending') throw failureOf({ decision, node });
  return {
    kind: 'requires_action',
    type: 'decision',
    nodeId: node.id,
    decisionId: decision.id,
    expiresAt: decision.expires_at?.toISOString(),
  };
};
