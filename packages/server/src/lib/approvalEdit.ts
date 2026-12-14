import { DomainError } from '../errors';
import { isNativeProposal } from './agentToolApproval';
import type { DecisionAnswer } from './deciderQuestions';
import type { ProposedAction } from './decisionApprovals';
import { compileJsonSchema, describeSchemaErrors } from './jsonSchemaValidator';
import { isPlainObject } from './plainObject';
import { toolReferences } from './resourceReferences';

declare const checked: unique symbol;

/**
 * Answers whose approval edit, when they carry one, the proposed action
 * accepts. Only {@link checkAnswerEdits} makes one, and every write of a
 * decision's answers takes one, so no answer path skips the check.
 */
export type CheckedAnswers = DecisionAnswer[] & { readonly [checked]: true };

const invalidEdit = (message: string): DomainError => {
  return new DomainError('DECISION_INVALID_EDIT', message);
};

/** A native tool has no `parameters` schema; its registry entry checks the edit. */
const assertValidNativeEdit = async (args: {
  toolId: string;
  editedArguments: Record<string, unknown>;
}): Promise<void> => {
  // Imported lazily: a static import puts the native registry on the
  // decisions↔agentKnowledge cycle, building it before its tool ids exist.
  const { nativeProposalEditError } =
    await import('./agentToolApprovalContinuation');
  const error = nativeProposalEditError({
    toolId: args.toolId,
    input: args.editedArguments,
  });
  if (error)
    throw invalidEdit(`edited arguments are not a valid call: ${error}`);
};

/**
 * Checks the `arguments` an approval is answered with against the action it
 * proposes: there must be one, and a stored tool's own `parameters` schema
 * must accept the edit, since nothing downstream re-reads it.
 *
 * Silent where there is nothing to check against: a tool that no longer
 * exists, declares no schema, or declares one ajv cannot compile.
 */
const assertValidEdit = async (args: {
  editedArguments: Record<string, unknown>;
  proposedAction: ProposedAction;
  projectId: number;
}): Promise<void> => {
  const toolId = args.proposedAction?.toolId;
  if (!toolId) {
    throw invalidEdit(
      'This decision proposes no action, so it takes no edited arguments.'
    );
  }
  if (isNativeProposal(toolId)) {
    await assertValidNativeEdit({
      toolId,
      editedArguments: args.editedArguments,
    });
    return;
  }
  const tool = await toolReferences.find({
    id: toolId,
    projectId: args.projectId,
    reach: 'project',
  });
  if (!isPlainObject(tool?.parameters)) return;
  const validate = compileJsonSchema(tool.parameters);
  if (!validate || validate(args.editedArguments)) return;
  throw invalidEdit(
    `edited arguments do not satisfy the tool's parameters schema: ${describeSchemaErrors(validate.errors)}`
  );
};

/**
 * Holds every approval answer's edited `arguments` to the proposed action,
 * whoever answered: a person, an agent or a tool. Throws
 * `DECISION_INVALID_EDIT` on the first edit the action refuses.
 */
export const checkAnswerEdits = async (args: {
  answers: DecisionAnswer[];
  proposedAction: ProposedAction;
  projectId: number;
}): Promise<CheckedAnswers> => {
  for (const answer of args.answers) {
    if (answer.type !== 'approval' || answer.arguments === null) continue;
    await assertValidEdit({
      editedArguments: answer.arguments,
      proposedAction: args.proposedAction,
      projectId: args.projectId,
    });
  }
  return args.answers as CheckedAnswers;
};
