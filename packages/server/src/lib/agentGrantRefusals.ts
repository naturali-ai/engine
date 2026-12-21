/**
 * A tool call the agent's own `policy_ids` refuse reaches the model as the
 * tool's error, and a person as a project exception: one open item per
 * agent, tool and missing action.
 */
import createDebug from 'debug';

import { DomainError } from '../errors';
import { readDeniedPrincipal } from './authorizationDenial';
import { fileException } from './exceptions';
import { loggableError } from './loggableError';

const log = createDebug('naturali-engine:agentGrantRefusals');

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
export const reportAgentGrantRefusal = async (args: {
  error: unknown;
  projectId: number;
  agentId: string;
  toolName: string;
}): Promise<void> => {
  const refusal = grantRefusalOf(args);
  if (!refusal) return;
  try {
    await fileException({
      projectId: args.projectId,
      kind: 'agent_grant_refused',
      title: `Agent ${args.agentId}: tool ${args.toolName} needs ${refusal.action}, which its policy_ids do not allow`,
      detail: {
        toolName: args.toolName,
        action: refusal.action,
        resource: refusal.resource,
      },
      agentId: args.agentId,
      dedupKey: `agent_grant_refused:${JSON.stringify([
        args.agentId,
        args.toolName,
        refusal.action,
      ])}`,
    });
  } catch (error) {
    // Reporting must not take the turn down; the model reads the refusal regardless.
    log(
      'reportAgentGrantRefusal: failed agent=%s error=%o',
      args.agentId,
      loggableError(error)
    );
  }
};
