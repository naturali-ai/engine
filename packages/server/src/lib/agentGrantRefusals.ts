/**
 * A tool call the agent's own `policy_ids` refuse reaches the model as the
 * tool's error, and a person as a project exception: one open item per
 * agent, tool and missing action. {@link runAgentToolCall} is the one place a
 * refusal is filed; every path that runs an agent's tool call crosses it.
 */
import type { Tool } from 'ai';
import createDebug from 'debug';

import { DomainError } from '../errors';
import { readDeniedPrincipal } from './authorizationDenial';
import { fileException } from './exceptions';
import { loggableError } from './loggableError';

const log = createDebug('naturali-engine:agentGrantRefusals');

/**
 * One tool call of an agent: `toolId` is the `tool_id` a held call of the tool
 * is proposed under, so a turn's call and an approved one name the same tool.
 * `agentId` is null where the proposing agent no longer resolves.
 */
export type AgentToolCall = {
  agentId: string | null;
  /** The project the agent's grant lives in. */
  projectId: number;
  toolId: string;
};

/** The action and resource `error` refuses under agent `agentId`'s grant; null for any other error. */
const grantRefusalOf = (args: {
  error: unknown;
  agentId: string;
}): { action: string; resource: string | null } | null => {
  const { error } = args;
  if (!(error instanceof DomainError) || !error.meta) return null;
  const principal = readDeniedPrincipal(error.meta.denied_by);
  if (principal?.type !== 'agent' || principal.id !== args.agentId) return null;
  const { action, resource } = error.meta;
  if (typeof action !== 'string') return null;
  return { action, resource: typeof resource === 'string' ? resource : null };
};

/** Files the refusal when `error` is one under the agent's grant; never throws. */
const reportAgentGrantRefusal = async (args: {
  error: unknown;
  call: AgentToolCall;
}): Promise<void> => {
  const { agentId, projectId, toolId } = args.call;
  if (agentId === null) return;
  const refusal = grantRefusalOf({ error: args.error, agentId });
  if (!refusal) return;
  try {
    await fileException({
      projectId,
      kind: 'agent_grant_refused',
      title: `Agent ${agentId}: tool ${toolId} needs ${refusal.action}, which its policy_ids do not allow`,
      detail: {
        toolId,
        action: refusal.action,
        resource: refusal.resource,
      },
      agentId,
      dedupKey: `agent_grant_refused:${JSON.stringify([
        agentId,
        toolId,
        refusal.action,
      ])}`,
    });
  } catch (error) {
    // Reporting must not take the call down; the model reads the refusal regardless.
    log(
      'reportAgentGrantRefusal: failed agent=%s error=%o',
      agentId,
      loggableError(error)
    );
  }
};

/**
 * Runs one tool call of an agent, filing it when the agent's grant refuses
 * it. The refusal is rethrown: what the caller answers is its own.
 */
export const runAgentToolCall = async <T>(args: {
  call: AgentToolCall;
  run: () => Promise<T>;
}): Promise<T> => {
  try {
    return await args.run();
  } catch (error) {
    await reportAgentGrantRefusal({ error, call: args.call });
    throw error;
  }
};

const GRANT_TOOL_ID: unique symbol = Symbol('naturali-engine.grantToolId');

type MarkedTool = Tool & { [GRANT_TOOL_ID]?: string };

/** Marks each of one binding's tools with its `tool_id`; the mark survives every wrapper that spreads the tool. */
export const markGrantToolId = (args: {
  tools: Record<string, Tool>;
  toolId: string;
}): Record<string, Tool> => {
  return Object.fromEntries(
    Object.entries(args.tools).map(([key, resolved]) => {
      const marked: MarkedTool = { ...resolved, [GRANT_TOOL_ID]: args.toolId };
      return [key, marked];
    })
  );
};

export const grantToolIdOf = (resolved: Tool): string | undefined => {
  const marked: MarkedTool = resolved;
  return marked[GRANT_TOOL_ID];
};
