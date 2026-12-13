import { DomainError } from '../errors';
import { toolReferences } from './resourceReferences';
import { serverSideToolProblem } from './toolsCallDispatch';
import { assertWriterHolds, startOf, type Writer } from './writerRule';

/**
 * What a guardrail starts when it is evaluated: the context tool it calls and
 * the decider it asks. A write naming either holds to both rules here.
 */

const CONTEXT_TOOL_PROBLEMS = {
  runs_on_client:
    'is a client tool, which cannot run server-side where a guardrail is evaluated',
  action_required:
    "needs the action to call in its preset_parameters: a guardrail's call names none",
} as const;

export const assertContextToolRunnable = async (args: {
  contextToolId: string | null | undefined;
  projectId: number;
}): Promise<void> => {
  const tools = await toolReferences.requireMany({
    ids: args.contextToolId ? [args.contextToolId] : [],
    projectId: args.projectId,
    reach: 'project',
  });
  const tool = args.contextToolId ? tools.get(args.contextToolId) : undefined;
  if (!tool) return;
  // The call's input is `{ call }`, which names no action.
  const problem = serverSideToolProblem({ tool, action: null, input: null });
  if (!problem) return;
  throw new DomainError(
    'VALIDATION_FAILED',
    `Guardrail context_tool_id '${tool.publicId}' ${CONTEXT_TOOL_PROBLEMS[problem]}.`
  );
};

/**
 * Holds the writer to what the guardrail starts on an evaluation: the context
 * tool it calls and the decider it asks.
 */
export const assertWriterStartsGuardrailWork = (args: {
  writer: Writer;
  projectId: number;
  contextToolId: string | null | undefined;
  deciderId: string | null | undefined;
}): Promise<unknown> => {
  return assertWriterHolds({
    carrier: 'guardrails',
    writer: args.writer,
    projectId: args.projectId,
    carried: {
      actions: [
        ...(args.contextToolId
          ? [startOf({ type: 'tool', id: args.contextToolId })]
          : []),
        ...(args.deciderId
          ? [startOf({ type: 'decider', id: args.deciderId })]
          : []),
      ],
    },
  });
};
