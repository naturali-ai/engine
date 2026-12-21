import { globCovers } from '@ttoss/iam';
import createDebug from 'debug';

import { db } from '../db';
import type { IsAllowedFn } from '../middleware/authProjectResolvers';
import { withRuntimeNeeds } from './actionRuntimeNeeds';
import type { AgentToolBinding } from './agentToolBindings';
import { resolveCarriedPolicies } from './attachedPolicies';
import { actionNotHeld } from './authorizationDenial';
import { carriedResource } from './carriedResource';
import type { PolicyDocument } from './iam';
import { policiesIsAllowed } from './policiesAllow';
import { toolReferences } from './resourceReferences';
import { carriedActionsOfTool, type CarriedTool } from './toolCarriedActions';

const log = createDebug('naturali-engine:agentGrantCoverage');

/** A tool bound to an agent, and how a refusal names it. */
export type AgentGrantTool = CarriedTool & { named: Record<string, string> };

/** An action a bound tool performs that the agent's policies allow on no resource. */
export type UngrantedToolAction = {
  tool: AgentGrantTool;
  action: string;
  resource: string;
};

const labelOf = (tool: AgentGrantTool): string => {
  return Object.values(tool.named)[0] ?? 'tool';
};

export const ungrantedMessage = (ungranted: UngrantedToolAction): string => {
  return `Tool '${labelOf(ungranted.tool)}' performs ${ungranted.action}, which the agent's policy_ids allow on no resource.`;
};

/** Whether the agent states policies its tools' actions are checked against. */
export const statesPolicies = (policyIds: unknown): policyIds is unknown[] => {
  return Array.isArray(policyIds) && policyIds.length > 0;
};

const coversAction = (args: { patterns: string[]; action: string }) => {
  return args.patterns.some((pattern) => {
    return globCovers({ outer: pattern, inner: args.action });
  });
};

/**
 * Whether some Allow of `documents` grants `action` on a resource no
 * unconditioned Deny of every resource takes back. A grant scoped to some
 * resources, or under a condition, counts: the turn decides it.
 */
export const grantsOnSomeResource = (args: {
  documents: readonly PolicyDocument[];
  action: string;
}): boolean => {
  const statements = args.documents.flatMap(({ statement }) => {
    return statement;
  });
  const deniedEverywhere = statements.some((statement) => {
    return (
      statement.effect === 'Deny' &&
      !statement.condition &&
      (statement.resource ?? ['*']).includes('*') &&
      coversAction({ patterns: statement.action, action: args.action })
    );
  });
  if (deniedEverywhere) return false;
  return statements.some((statement) => {
    return (
      statement.effect === 'Allow' &&
      coversAction({ patterns: statement.action, action: args.action })
    );
  });
};

/** The agent's policies a write is checked against: `isAllowed` and their documents. */
export type AgentPolicies = {
  isAllowed: IsAllowedFn;
  documents: readonly PolicyDocument[];
};

/**
 * The first action a tool performs, or a route serving it also checks
 * (`ACTION_RUNTIME_NEEDS`), that the agent's policies allow on no resource;
 * `null` otherwise. An action refused only on the resource a call may target
 * passes: the turn checks the target it names.
 */
export const findUngrantedToolAction = async (args: {
  policies: AgentPolicies;
  projectPublicId: string;
  tools: AgentGrantTool[];
}): Promise<UngrantedToolAction | null> => {
  const { policies } = args;
  for (const tool of args.tools) {
    for (const carried of withRuntimeNeeds(carriedActionsOfTool(tool))) {
      const resource = await carriedResource({
        projectPublicId: args.projectPublicId,
        target: carried,
      });
      const allowed = await policies.isAllowed({
        projectPublicId: args.projectPublicId,
        action: carried.action,
        resource,
        context: carried.context,
      });
      if (allowed) continue;
      if (
        grantsOnSomeResource({
          documents: policies.documents,
          action: carried.action,
        })
      ) {
        continue;
      }
      return { tool, action: carried.action, resource };
    }
  }
  return null;
};

/** The agent's policies, with any a template declares, as its turns read them. */
export const agentPolicies = async (args: {
  policyIds: string[];
  projectPublicId: string;
  declared?: readonly PolicyDocument[];
}): Promise<AgentPolicies> => {
  const carrier = 'agentRunAsAgent';
  const stored = await resolveCarriedPolicies({
    carrier,
    policyIds: args.policyIds,
    actorId: null,
  });
  return {
    isAllowed: policiesIsAllowed({ carrier, ...args }),
    documents: [
      ...stored.map(({ document }) => {
        return document;
      }),
      ...(args.declared ?? []),
    ],
  };
};

/**
 * The tools `ids` name in the agent's project, shared ones included, in their
 * order; an id naming none is skipped.
 */
export const storedAgentTools = async (args: {
  projectId: number;
  ids: string[];
}): Promise<AgentGrantTool[]> => {
  const rows = await toolReferences.findMany({ ...args, reach: 'shares' });
  return args.ids.flatMap((id) => {
    const row = rows.get(id);
    if (!row) return [];
    return [
      {
        type: row.type as string,
        mcp: row.mcp as object | null,
        actions: row.actions as string[] | null,
        pipeline: row.pipeline as object | null,
        named: { tool_id: id },
      },
    ];
  });
};

const boundTools = async (args: {
  projectId: number;
  bindings: AgentToolBinding[];
}): Promise<AgentGrantTool[]> => {
  const { bindings } = args;
  const stored = await storedAgentTools({
    projectId: args.projectId,
    ids: bindings.flatMap((binding) => {
      return binding.toolId ? [binding.toolId] : [];
    }),
  });
  const inline = bindings.flatMap((binding): AgentGrantTool[] => {
    const { tool } = binding;
    if (!tool) return [];
    return [
      {
        type: tool.type ?? 'http',
        mcp: tool.mcp,
        actions: tool.actions,
        pipeline: tool.pipeline,
        named: { tool_name: tool.name },
      },
    ];
  });
  return [...stored, ...inline];
};

/**
 * An agent's turns run its tools under its `policy_ids`, so a write stating
 * policies that allow an action a bound tool performs on no resource is
 * refused rather than failing every call of that tool. An agent stating none
 * is not checked.
 */
export const assertAgentGrantHolds = async (args: {
  projectId: number;
  policyIds: unknown;
  toolBindings: AgentToolBinding[] | null | undefined;
}): Promise<void> => {
  const { policyIds } = args;
  if (!statesPolicies(policyIds) || !args.toolBindings) return;
  const tools = await boundTools({
    projectId: args.projectId,
    bindings: args.toolBindings,
  });
  if (tools.length === 0) return;
  const project = await db.Project.findByPk(args.projectId, {
    attributes: ['publicId'],
    rejectOnEmpty: true,
  });
  const projectPublicId = project.publicId as string;
  const policies = await agentPolicies({
    policyIds: policyIds.map(String),
    projectPublicId,
  });
  const ungranted = await findUngrantedToolAction({
    policies,
    projectPublicId,
    tools,
  });
  if (!ungranted) return;
  log('assertAgentGrantHolds: refused %s', ungranted.action);
  throw actionNotHeld({
    refusedBy: policies.isAllowed.refusedBy,
    action: ungranted.action,
    resource: ungranted.resource,
    message: ungrantedMessage(ungranted),
    meta: ungranted.tool.named,
  });
};
