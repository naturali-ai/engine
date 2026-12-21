/**
 * Plans the refusal `assertAgentGrantHolds` makes at apply, and warns of an
 * action a bound tool performs that the agent's `policy_ids` allow on no
 * resource. Policies and tools the template declares are read from their
 * declarations; a value that resolves only at apply leaves the agent to the
 * apply's check.
 */
import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import {
  type AgentGrantTool,
  agentPolicies,
  refusesWrite,
  statesPolicies,
  storedAgentTools,
  ungrantedMessage,
  ungrantedToolActions,
} from './agentGrantCoverage';
import { holdsFormationExpression } from './formation-modules/formationSpecLoader';
import { isFormationExpression } from './formationIntrinsics';
import { normalizeDeclaredProperties } from './formationsProperties';
import type { ValidationError } from './formationsTypes';
import type { PolicyDocument } from './iam';
import { isPlainObject } from './plainObject';
import { carriedActionsOfTool } from './toolCarriedActions';

const log = createDebug('naturali-engine:formationAgentGrant');

/** Where a template is checked when it names no project. */
const UNNAMED_PROJECT = 'proj_formation_validation';

/** A literal project in a document reads differently in an unnamed project. */
const NAMES_A_PROJECT = /srn:project\/(?!\*)/;

type Declarations = Record<string, unknown>;

const declared = (args: {
  resources: Declarations;
  value: unknown;
  type: string;
}): Record<string, unknown> | null => {
  const { value } = args;
  if (!isPlainObject(value) || !isFormationExpression(value)) return null;
  if (!('ref' in value) || typeof value.ref !== 'string') return null;
  const declaration = args.resources[value.ref];
  if (!isPlainObject(declaration) || declaration.type !== args.type) {
    return null;
  }
  return isPlainObject(declaration.properties)
    ? normalizeDeclaredProperties(declaration.properties)
    : null;
};

type DeclaredPolicies = { policyIds: string[]; documents: PolicyDocument[] };

/** The agent's policies, or `null` when one resolves only at apply. */
const declaredPolicies = (args: {
  resources: Declarations;
  entries: unknown[];
  named: boolean;
}): DeclaredPolicies | null => {
  const policies: DeclaredPolicies = { policyIds: [], documents: [] };
  for (const entry of args.entries) {
    if (typeof entry === 'string') {
      if (!args.named) return null;
      policies.policyIds.push(entry);
      continue;
    }
    const document = declared({
      ...args,
      value: entry,
      type: 'policy',
    })?.document;
    if (!isPlainObject(document) || holdsFormationExpression(document)) {
      return null;
    }
    if (!args.named && NAMES_A_PROJECT.test(JSON.stringify(document))) {
      return null;
    }
    policies.documents.push(document as PolicyDocument);
  }
  return policies;
};

/** Whether what `tool` performs can be read before the apply. */
const readable = (tool: AgentGrantTool): boolean => {
  try {
    carriedActionsOfTool(tool);
    return true;
  } catch (error) {
    if (error instanceof DomainError) return false;
    throw error;
  }
};

/** The tool a binding's `ref` declares, or `null` when it resolves only at apply. */
const declaredTool = (args: {
  resources: Declarations;
  toolId: unknown;
}): AgentGrantTool | null => {
  const { toolId } = args;
  const properties = declared({ ...args, value: toolId, type: 'tool' });
  if (!properties || !isPlainObject(toolId)) return null;
  const { type, mcp, actions, pipeline } = properties;
  if (holdsFormationExpression({ type, mcp, actions, pipeline })) return null;
  return {
    type: typeof type === 'string' ? type : 'http',
    mcp: isPlainObject(mcp) ? mcp : null,
    actions: Array.isArray(actions) ? actions.map(String) : null,
    pipeline: isPlainObject(pipeline) ? pipeline : null,
    named: { tool: String(toolId.ref) },
  };
};

/**
 * The tools the bindings name that can be read before the apply; a stored
 * one only in the formation's project.
 */
const agentTools = async (args: {
  resources: Declarations;
  bindings: unknown[];
  projectId: number | null;
}): Promise<AgentGrantTool[]> => {
  const storedIds: string[] = [];
  const tools: AgentGrantTool[] = [];
  for (const binding of args.bindings) {
    const toolId = isPlainObject(binding) ? binding.tool_id : undefined;
    if (typeof toolId === 'string') {
      storedIds.push(toolId);
      continue;
    }
    const tool = declaredTool({ resources: args.resources, toolId });
    if (tool) tools.push(tool);
  }
  const stored =
    args.projectId === null
      ? []
      : await storedAgentTools({ projectId: args.projectId, ids: storedIds });
  return [...stored, ...tools].filter(readable);
};

/** An agent declaration stating policies and tool bindings. */
const declaredAgent = (args: {
  resources: Declarations;
  logicalId: string;
}): { entries: unknown[]; bindings: unknown[] } | null => {
  const declaration = args.resources[args.logicalId];
  if (!isPlainObject(declaration) || declaration.type !== 'agent') return null;
  if (!isPlainObject(declaration.properties)) return null;
  const properties = normalizeDeclaredProperties(declaration.properties);
  const { policy_ids: entries, tool_bindings: bindings } = properties;
  if (!statesPolicies(entries) || !Array.isArray(bindings)) return null;
  return { entries, bindings };
};

type FormationProject = { id: number; publicId: string } | null;

/** What validation reports for one agent: refusals and warnings. */
export type AgentGrantFindings = {
  errors: ValidationError[];
  warnings: ValidationError[];
};

const NO_FINDINGS: AgentGrantFindings = { errors: [], warnings: [] };

const agentGrantFindings = async (args: {
  resources: Declarations;
  logicalId: string;
  project: FormationProject;
}): Promise<AgentGrantFindings> => {
  const { project } = args;
  const agent = declaredAgent(args);
  if (!agent) return NO_FINDINGS;
  const { entries, bindings } = agent;
  const policies = declaredPolicies({
    resources: args.resources,
    entries,
    named: project !== null,
  });
  if (!policies) return NO_FINDINGS;
  const tools = await agentTools({
    resources: args.resources,
    bindings,
    projectId: project?.id ?? null,
  });
  if (tools.length === 0) return NO_FINDINGS;
  const projectPublicId = project?.publicId ?? UNNAMED_PROJECT;
  const ungranted = await ungrantedToolActions({
    policies: await agentPolicies({
      policyIds: policies.policyIds,
      projectPublicId,
      declared: policies.documents,
    }),
    projectPublicId,
    tools,
  });
  const path = `resources.${args.logicalId}.properties.policy_ids`;
  const findings: AgentGrantFindings = { errors: [], warnings: [] };
  for (const entry of ungranted) {
    const finding = { path, message: ungrantedMessage(entry) };
    (refusesWrite(entry) ? findings.errors : findings.warnings).push(finding);
  }
  return findings;
};

const formationProject = async (
  publicId: string | null
): Promise<FormationProject> => {
  if (publicId === null) return null;
  const row = await db.Project.findOne({
    where: { publicId },
    attributes: ['id'],
  });
  return row ? { id: row.id as number, publicId } : null;
};

/**
 * Each declared agent's refusals (a held action's missing need) and warnings
 * (an action allowed on no resource).
 */
export const agentGrantChecks = async (args: {
  resources: Declarations;
  projectPublicId: string | null;
}): Promise<AgentGrantFindings> => {
  const project = await formationProject(args.projectPublicId);
  const checks: AgentGrantFindings = { errors: [], warnings: [] };
  for (const logicalId of Object.keys(args.resources)) {
    const found = await agentGrantFindings({
      resources: args.resources,
      logicalId,
      project,
    });
    checks.errors.push(...found.errors);
    checks.warnings.push(...found.warnings);
  }
  log(
    'agentGrantChecks: errors=%d warnings=%d',
    checks.errors.length,
    checks.warnings.length
  );
  return checks;
};
