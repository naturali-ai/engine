import createDebug from 'debug';

import {
  type AgentAuthority,
  resolveAgentAuthority,
  unresolvedAgentAuthority,
} from './agentAuthority';
import { emitClientToolReHandoff } from './agentClientToolReHandoff';
import { resolveContinuationAuthority } from './agentDecisionContinuation';
import { runAgentToolCall } from './agentGrantRefusals';
import {
  runApprovedWriteMemory,
  WRITE_MEMORY_TOOL_ID,
  writeMemoryEditChecks,
  writeMemoryInputError,
} from './agentKnowledge';
import type { AgentNotice } from './agentNotice';
import { isInlineProposal, isNativeProposal } from './agentToolApproval';
import type { DecisionOutput, HeldApproval } from './decisionApprovals';
import { resolveServerToolContextIdentity } from './generationAttribution';
import { countStoredToolResult } from './generationProvenance';
import { loggableError } from './loggableError';
import { isPlainObject } from './plainObject';
import { agentReferences } from './resourceReferences';
import { toolCallRunsAs } from './toolCallRunsAs';
import { pinServerIdentityToolContext } from './toolContext';
import { toolErrorAnswer } from './toolErrorRelay';
import { callTool } from './tools';
import { meterNativeToolExecution } from './usageToolRecording';
import { type WorkAuthority } from './workAuthority';

const log = createDebug('naturali-engine:decisions');

const errorMessage = (error: unknown): string => {
  return error instanceof Error ? error.message : String(error);
};

/** The end user the proposing generation ran for, bound into its policies. */
const proposingActorId = async (
  generationId: string | null | undefined
): Promise<string | null> => {
  return (await toolCallRunsAs(generationId)).actorId;
};

/**
 * The proposing agent's caps as they stand now, the same the agent's
 * own calls are held to.
 */
const proposingAgentAuthority = async (args: {
  item: HeldApproval;
  projectInternalId: number;
}): Promise<AgentAuthority> => {
  const agent = args.item.agentId
    ? await agentReferences.find({
        id: args.item.agentId,
        projectId: args.projectInternalId,
        reach: 'project',
      })
    : null;
  if (!agent) return unresolvedAgentAuthority(args.item.agentId ?? null);
  return resolveAgentAuthority({
    agentId: agent.publicId,
    runAs: agent.runAs,
    policyIds: agent.policyIds,
    ownerProjectId: agent.projectId as number,
    actorId: await proposingActorId(args.item.generationId),
    projectPublicId: args.item.projectPublicId,
  });
};

type NativeExecuteArgs = {
  item: HeldApproval;
  projectInternalId: number;
  input: Record<string, unknown>;
  authority: WorkAuthority | null;
  markExecuted: () => void;
};

/** The approved `write_memory` call, run as the agent that proposed it. */
const executeApprovedWriteMemory = async (
  args: NativeExecuteArgs
): Promise<object> => {
  const agent = args.item.agentId
    ? await agentReferences.find({
        id: args.item.agentId,
        projectId: args.projectInternalId,
        reach: 'project',
      })
    : null;
  const actorId = await proposingActorId(args.item.generationId);
  return runApprovedWriteMemory({
    agent,
    generationId: args.item.generationId ?? null,
    projectId: args.projectInternalId,
    authority: args.authority,
    agentAuthority: await proposingAgentAuthority({
      item: args.item,
      projectInternalId: args.projectInternalId,
    }),
    actorId: actorId ?? undefined,
    input: args.input,
    markExecuted: args.markExecuted,
  });
};

type EditCheck = {
  action: string;
  resource: string;
  context?: Record<string, string>;
};

/** Everything resolution needs to know about one native tool, a tool with no row. */
type NativeTool = {
  /** How an approved call runs; `markExecuted` when its side effect starts. */
  execute: (args: NativeExecuteArgs) => Promise<object>;
  /**
   * What an approver must hold, beyond `tools:CallTool`, to edit a held call:
   * the work the call performs in-process, which nothing else checks against
   * the approver.
   */
  editChecks: (args: {
    agentId: string | null;
    projectId: number;
    projectPublicId: string;
  }) => Promise<EditCheck[]>;
  /**
   * Why an input cannot be a call of this tool, or `null`. With no tool row
   * there is no `parameters` schema to check an edit against, so this is it.
   */
  inputError: (input: Record<string, unknown>) => string | null;
};

/**
 * Every native tool, by `tool_id`. One missing here is refused at resolution
 * rather than looked up as a stored tool, so an edit of it adds nothing.
 */
const NATIVE_TOOLS: Record<string, NativeTool | undefined> = {
  [WRITE_MEMORY_TOOL_ID]: {
    execute: executeApprovedWriteMemory,
    editChecks: writeMemoryEditChecks,
    inputError: writeMemoryInputError,
  },
};

export const nativeProposalEditChecks = async (args: {
  toolId: string;
  agentId: string | null;
  projectId: number;
  projectPublicId: string;
}): Promise<EditCheck[]> => {
  return (await NATIVE_TOOLS[args.toolId]?.editChecks(args)) ?? [];
};

/**
 * Why an edit of a held native call is refused, or `null`. A native tool
 * missing from {@link NATIVE_TOOLS} recognises no input, so its edit is refused.
 */
export const nativeProposalEditError = (args: {
  toolId: string;
  input: Record<string, unknown>;
}): string | null => {
  const nativeTool = NATIVE_TOOLS[args.toolId];
  if (!nativeTool) return `${args.toolId} takes no edited arguments.`;
  return nativeTool.inputError(args.input);
};

const executeApprovedNativeAction = async (args: {
  toolId: string;
  item: HeldApproval;
  projectInternalId: number;
  input: Record<string, unknown>;
  authority: WorkAuthority | null;
}): Promise<object> => {
  const nativeTool = NATIVE_TOOLS[args.toolId];
  if (!nativeTool) {
    return {
      error: `The approved action targets ${args.toolId}, which cannot be executed at resolution time.`,
    };
  }
  // Metered here, once for every native tool, under the proposing turn: the
  // approver released the call, as for an approved stored tool.
  return meterNativeToolExecution({
    meter: {
      projectId: args.projectInternalId,
      toolId: args.toolId,
      attribution: { generationId: args.item.generationId },
      authority: args.authority,
    },
    run: (markExecuted) => {
      return nativeTool.execute({
        item: args.item,
        projectInternalId: args.projectInternalId,
        input: args.input,
        authority: args.authority,
        markExecuted,
      });
    },
  });
};

/** The answerer's bag, for the end user the proposing generation ran for. */
const approvedCallToolContext = async (args: {
  item: HeldApproval;
  toolContext?: Record<string, string>;
}): Promise<Record<string, string> | undefined> => {
  return pinServerIdentityToolContext({
    toolContext: args.toolContext,
    identity: await resolveServerToolContextIdentity({
      sessionId: args.item.sessionId,
      actorId: await proposingActorId(args.item.generationId),
    }),
  });
};

/** An approved call of a persisted tool, through `callTool`. */
const executeApprovedStoredAction = async (args: {
  item: HeldApproval;
  proposed: { toolId: string; action?: string; arguments: object };
  input: Record<string, unknown>;
  projectInternalId: number;
  authority: WorkAuthority | null;
  toolContext?: Record<string, string>;
}): Promise<object> => {
  const { proposed } = args;
  log(
    'executeApprovedAction: id=%s toolId=%s action=%s',
    args.item.id,
    proposed.toolId,
    proposed.action ?? '(none)'
  );

  const rawResult = await callTool({
    // The guardrail that filed this approval is what classified the call, and a
    // human then approved these arguments; re-classifying would re-decide what
    // the sign-off already settled.
    guardrails: 'already-adjudicated',
    // The agent's binding may name a tool another project shares with it.
    projectId: args.projectInternalId,
    reach: 'shares',
    id: proposed.toolId,
    action: proposed.action,
    input: args.input,
    // The approved action runs as the chain's principal too, not just the
    // continuation that reports it — a proposed `builtin` call is executed here,
    // and without the credential it reaches the loopback unauthenticated.
    authority: args.authority,
    toolContext: await approvedCallToolContext(args),
    attribution: { generationId: args.item.generationId },
    signedOff: {
      frozenArguments: isPlainObject(proposed.arguments)
        ? proposed.arguments
        : {},
    },
    agentAuthority: await proposingAgentAuthority({
      item: args.item,
      projectInternalId: args.projectInternalId,
    }),
  });

  // The result enters the continuation, which starts from the proposing row.
  await countStoredToolResult({
    generationId: args.item.generationId,
    toolId: proposed.toolId,
    action: proposed.action,
  });

  return isPlainObject(rawResult) ? rawResult : { output: rawResult };
};

/**
 * Executes the frozen (or edited) proposed action at resolution time, through
 * {@link runAgentToolCall}, and returns its output as the decision `result`. A
 * persisted tool runs through `callTool`, which re-applies preset parameters
 * and output mapping; a native tool runs through its {@link NATIVE_TOOLS}
 * entry. An inline tool has nothing to execute against, so it carries a
 * structured note instead of a result.
 */
const executeApprovedAction = async (args: {
  item: HeldApproval;
  editedArgs: object | null;
  projectInternalId: number;
  authority: WorkAuthority | null;
  toolContext?: Record<string, string>;
}): Promise<object | null> => {
  const proposed = args.item.proposedAction;
  if (!proposed?.toolId || isInlineProposal(proposed.toolId)) {
    return {
      error:
        'The approved action targets an inline tool and cannot be executed at resolution time.',
    };
  }
  const input = (args.editedArgs ?? proposed.arguments ?? {}) as Record<
    string,
    unknown
  >;

  return runAgentToolCall({
    call: {
      agentId: args.item.agentId,
      projectId: args.projectInternalId,
      toolId: proposed.toolId,
    },
    run: () => {
      if (isNativeProposal(proposed.toolId)) {
        return executeApprovedNativeAction({
          toolId: proposed.toolId,
          item: args.item,
          projectInternalId: args.projectInternalId,
          input,
          authority: args.authority,
        });
      }
      return executeApprovedStoredAction({ ...args, proposed, input });
    },
  });
};

/** The settled decision as the result of the call it held. */
const callResultOf = (decision: DecisionOutput): Record<string, unknown> => {
  const settled = {
    status: decision.decision,
    decision_id: decision.decisionId,
  };
  switch (decision.decision) {
    case 'approved':
      return {
        ...settled,
        ...(decision.editedArgs
          ? { edited_arguments: decision.editedArgs }
          : {}),
        result: decision.result,
      };
    case 'rejected':
      return { ...settled, executed: false, reason: decision.reason };
    case 'expired':
      return {
        ...settled,
        executed: false,
        message:
          'Nobody decided in time. Do not silently retry; report the staleness.',
      };
  }
};

/** The settled decision in words, for a reader of the conversation. */
const continuationText = (args: {
  item: HeldApproval;
  decision: DecisionOutput;
}): string => {
  const { item, decision } = args;
  // Always a tool-call item here (guarded upstream), so proposedAction is set;
  // fall back defensively rather than asserting.
  const proposed = item.proposedAction;
  const toolRef = proposed?.action
    ? `${proposed.toolId} (${proposed.action})`
    : (proposed?.toolId ?? 'the requested tool');
  const parts = [
    `Approval decision ${decision.decisionId} for your proposed call to tool ${toolRef} was ${decision.decision}.`,
  ];
  if (decision.editedArgs) {
    parts.push(
      `It was approved with edited arguments: ${JSON.stringify(decision.editedArgs)}.`
    );
  }
  if (decision.decision === 'approved') {
    parts.push(
      `The action has been executed. Result: ${JSON.stringify(decision.result)}.`
    );
  } else if (decision.decision === 'rejected') {
    parts.push(
      `Nothing was executed. Reason: ${decision.reason ?? 'no reason given'}.`
    );
  } else {
    parts.push(
      'It expired before a human decided, so nothing was executed. Do not silently retry; report the staleness.'
    );
  }
  return parts.join(' ');
};

const continuationNotice = (args: {
  item: HeldApproval;
  decision: DecisionOutput;
}): AgentNotice => {
  const { decision } = args;
  return {
    text: continuationText(args),
    outcome: {
      decisionId: decision.decisionId,
      editedArguments: isPlainObject(decision.editedArgs)
        ? decision.editedArgs
        : null,
      result: callResultOf(decision),
    },
  };
};

/**
 * Runs what a settled approval lets go on, and returns what its agent is told;
 * null when nothing is left to tell. `startEffect` is called before an approved
 * call can act on the world.
 */
export const resumeHeldCall = async (args: {
  item: HeldApproval;
  decision: DecisionOutput;
  toolContext?: Record<string, string>;
  startEffect: () => Promise<void>;
}): Promise<AgentNotice | null> => {
  const { item, decision, toolContext } = args;
  if (decision.decision !== 'approved') {
    return continuationNotice({ item, decision });
  }
  const projectInternalId = item.projectId;
  const authority = await resolveContinuationAuthority({ item });
  await args.startEffect();
  try {
    // A client tool cannot run server-side, so approval re-hands the call off
    // via a fresh linked generation and there is no server-side result or NL
    // continuation — the client resumes the loop itself.
    const { editedArgs } = decision;
    const call = {
      item,
      editedArgs,
      projectInternalId,
      authority,
      toolContext,
    };
    if (await emitClientToolReHandoff(call)) return null;
    const result = await executeApprovedAction(call);
    return continuationNotice({
      item,
      decision: { ...decision, result },
    });
  } catch (error) {
    log('resumeHeldCall failed id=%s %o', item.id, loggableError(error));
    // An error this API relays or decides keeps the code and meta a model
    // reads elsewhere.
    const result = toolErrorAnswer(error)?.result ?? {
      error: errorMessage(error),
    };
    return continuationNotice({
      item,
      decision: { ...decision, result },
    });
  }
};
