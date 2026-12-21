import type { ListedRows } from '@ttoss/iam';
import createDebug from 'debug';

import { db } from '../db';
import { withRuntimeNeeds } from './actionRuntimeNeeds';
import type { AgentToolBinding } from './agentToolBindings';
import { actionNotHeld } from './authorizationDenial';
import { carriedResource, parentOf } from './carriedResource';
import type { PolicyDocument } from './iam';
import { IAM } from './iamEngine';
import { type PoliciesReader, policiesReader } from './policiesAllow';
import { toolReferences } from './resourceReferences';
import { projectSrn } from './srnNames';
import { findSrnType, WHOLE_ROOT } from './srnRegistry';
import { carriedActionsOfTool, type CarriedTool } from './toolCarriedActions';
import type { CarriedAction } from './writerRule';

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
  return `Tool '${labelOf(ungranted.tool)}' performs ${ungranted.action} on ${ungranted.resource}, which the agent's policy_ids allow on no resource.`;
};

/** Whether the agent states policies its tools' actions are checked against. */
export const statesPolicies = (policyIds: unknown): policyIds is unknown[] => {
  return Array.isArray(policyIds) && policyIds.length > 0;
};

/** The rows a type target's action reaches, rows of every parent of a nested type. */
const listedRows = (args: {
  projectPublicId: string;
  target: CarriedAction;
}): ListedRows | null => {
  const { target } = args;
  if (target.resourceType === WHOLE_ROOT || target.resourceId !== undefined) {
    return null;
  }
  if (!findSrnType(target.resourceType)) return null;
  const parent = parentOf(target);
  // Every row shape a store may give, so only a grant no row can meet is `none`.
  return {
    root: { type: 'project', id: args.projectPublicId },
    resourceType: target.resourceType,
    parent,
    hasPath: true,
    rowTagged: true,
    parentTagged: true,
    rowSystemTagged: true,
    parentSystemTagged: true,
  };
};

/**
 * Whether `reader` allows `target`'s action on any resource it names: the
 * named one, else some row of its type. A grant scoped to some rows passes
 * here and is checked on each call when the agent runs.
 */
const allowsSomewhere = async (args: {
  reader: PoliciesReader;
  projectPublicId: string;
  target: CarriedAction;
  resource: string;
}): Promise<boolean> => {
  const { reader, projectPublicId, target } = args;
  const allowed = await reader.isAllowed({
    projectPublicId,
    action: target.action,
    resource: args.resource,
    context: target.context,
  });
  if (allowed) return true;
  const list = listedRows({ projectPublicId, target });
  if (!list) return false;
  const [policies, links] = await Promise.all([
    reader.getPolicies(projectPublicId),
    reader.getSrnLinks(projectSrn({ projectId: projectPublicId })),
  ]);
  const filter = IAM.compileRowFilter({
    policies,
    action: target.action,
    list: { ...list, links },
    context: target.context,
  });
  return filter.kind !== 'none';
};

/**
 * The first action a tool performs, or a route serving it also checks
 * (`ACTION_RUNTIME_NEEDS`), that `reader` allows on no resource; `null` when
 * each is allowed somewhere.
 */
export const findUngrantedToolAction = async (args: {
  reader: PoliciesReader;
  projectPublicId: string;
  tools: AgentGrantTool[];
}): Promise<UngrantedToolAction | null> => {
  for (const tool of args.tools) {
    for (const target of withRuntimeNeeds(carriedActionsOfTool(tool))) {
      const resource = await carriedResource({
        projectPublicId: args.projectPublicId,
        target,
      });
      const allowed = await allowsSomewhere({ ...args, target, resource });
      if (!allowed) return { tool, action: target.action, resource };
    }
  }
  return null;
};

/** The agent's policies, with any a template declares, as its turns read them. */
export const agentPoliciesReader = (args: {
  policyIds: string[];
  projectPublicId: string;
  declared?: readonly PolicyDocument[];
}): PoliciesReader => {
  return policiesReader({ carrier: 'agentRunAsAgent', ...args });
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
  const reader = agentPoliciesReader({
    policyIds: policyIds.map(String),
    projectPublicId,
  });
  const ungranted = await findUngrantedToolAction({
    reader,
    projectPublicId,
    tools,
  });
  if (!ungranted) return;
  log('assertAgentGrantHolds: refused %s', ungranted.action);
  throw actionNotHeld({
    refusedBy: reader.isAllowed.refusedBy,
    action: ungranted.action,
    resource: ungranted.resource,
    message: ungrantedMessage(ungranted),
    meta: ungranted.tool.named,
  });
};
