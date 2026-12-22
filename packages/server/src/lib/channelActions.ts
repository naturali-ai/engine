import { db } from '../db';
import { DomainError } from '../errors';
import { assertActionConfig } from './channelConfigKeys';
import {
  AGENT_ACTIONS,
  type ChannelActionName,
  type ChannelDefinition,
} from './channelDefinition';
import { agentReferences } from './resourceReferences';

/** How often a fixed text answers one address. */
export type ActionRepeat = 'every' | 'once' | { after_seconds: number };

/** An action as a response shows it and a write states it. */
export type ActionFields = {
  action: ChannelActionName;
  agent_id: string | null;
  text: string | null;
  repeat: ActionRepeat | null;
  language: string | null;
  config: Record<string, unknown> | null;
};

export type ActionBody = { action: ChannelActionName } & Partial<
  Omit<ActionFields, 'action'>
>;

/** An address that decides nothing of its own. */
export type NoAction = { [K in keyof ActionFields]: null };

const NO_ACTION: NoAction = {
  action: null,
  agent_id: null,
  text: null,
  repeat: null,
  language: null,
  config: null,
};

/** What `Channel`, `ChannelRoute` and `Address` store of an action. */
type ActionColumns = {
  agentId: number | null;
  agentPublicId: string | null;
  action: object | null;
};

type StoredAction = Omit<ActionFields, 'agent_id'>;

export const runsAgent = (action: ChannelActionName | null): boolean => {
  return action !== null && AGENT_ACTIONS.includes(action);
};

const invalid = (args: { field: string; message: string }): DomainError => {
  return new DomainError('VALIDATION_FAILED', args.message, {
    field: args.field,
  });
};

/** The fields each action reads beside `language` and `config`. */
const readsField = (args: {
  action: ChannelActionName;
  field: 'agent_id' | 'text' | 'repeat';
}): boolean => {
  return args.field === 'agent_id'
    ? runsAgent(args.action)
    : args.action === 'message';
};

/** Refuses a field the action does not read, and the absence of one it needs. */
const assertActionFields = (fields: ActionFields): void => {
  const { action } = fields;
  for (const field of ['agent_id', 'text', 'repeat'] as const) {
    if (fields[field] === null || readsField({ action, field })) continue;
    throw invalid({
      field,
      message: `\`${field}\` is not read by a \`${action}\` action.`,
    });
  }
  const required = runsAgent(action) ? 'agent_id' : 'text';
  if (action === 'silence' || fields[required]?.trim()) return;
  throw invalid({
    field: required,
    message: `\`${required}\` is required when \`action\` is \`${action}\`.`,
  });
};

/**
 * One reading of an action, wherever it is written: `agent` and `oneshot` name
 * their agent, `message` its text, and a field the action does not read is
 * refused rather than stored unread.
 */
export const parseAction = (args: {
  definition: ChannelDefinition;
  body: ActionBody;
}): ActionFields => {
  const { action } = args.body;
  const fields: ActionFields = { ...NO_ACTION, ...args.body };
  assertActionFields(fields);
  assertActionConfig({
    definition: args.definition,
    action,
    config: fields.config ?? {},
  });
  return action === 'message'
    ? { ...fields, repeat: fields.repeat ?? 'every' }
    : fields;
};

/**
 * The action a partial write leaves: the stored one with the fields sent, less
 * those a new `action` does not read. `null` clears it.
 */
export const mergeAction = (args: {
  stored: ActionFields | NoAction;
  body: Partial<ActionFields> | Partial<NoAction>;
}): ActionBody | null => {
  const { stored, body } = args;
  const action = body.action === undefined ? stored.action : body.action;
  if (action === null) return null;
  const kept: Partial<ActionFields> = {};
  if (stored.action !== null) {
    const { language, config, agent_id, text, repeat } = stored;
    kept.language = language;
    if (stored.action === action) kept.config = config;
    if (readsField({ action, field: 'agent_id' })) kept.agent_id = agent_id;
    if (readsField({ action, field: 'text' })) {
      kept.text = text;
      kept.repeat = repeat;
    }
  }
  return { ...kept, ...body, action };
};

const isStoredAction = (value: object): value is StoredAction => {
  return 'action' in value;
};

/** An action's stored columns as a response shows them. */
export const actionOf = (row: ActionColumns): ActionFields | NoAction => {
  if (row.action === null || !isStoredAction(row.action)) return NO_ACTION;
  const { action, text, repeat, language, config } = row.action;
  return {
    action,
    agent_id: row.agentPublicId,
    text,
    repeat,
    language,
    config,
  };
};

/**
 * The columns an action is stored in. Its agent is the project's own or one
 * shared with it.
 */
export const actionColumns = async (args: {
  projectId: number;
  action: ActionFields | null;
}): Promise<ActionColumns> => {
  if (args.action === null) {
    return { agentId: null, agentPublicId: null, action: null };
  }
  const { agent_id: agentPublicId, ...action } = args.action;
  if (agentPublicId === null) {
    return { agentId: null, agentPublicId: null, action };
  }
  const agent = await agentReferences.find({
    id: agentPublicId,
    projectId: args.projectId,
    reach: 'shares',
  });
  if (!agent) {
    throw new DomainError(
      'AGENT_NOT_FOUND',
      `Agent '${agentPublicId}' not found in this project.`
    );
  }
  return { agentId: agent.id as number, agentPublicId, action };
};

/** The agent of an action, joined to the row that stores it. */
export type ActionAgent = Pick<
  InstanceType<(typeof db)['Agent']>,
  'publicId' | 'runAs' | 'toolBindings'
>;

type AgentInclude = {
  model: (typeof db)['Agent'];
  as: string;
  attributes: string[];
};

export const actionAgentInclude = (): AgentInclude => {
  return {
    model: db.Agent,
    as: 'agent',
    attributes: ['publicId', 'runAs', 'toolBindings'],
  };
};

/** Something the write stored that will not work as its writer may expect. */
export type ChannelWarning = {
  code: 'agent_without_tools' | 'unreachable_surface';
  message: string;
};

/**
 * A channel acts for nobody, so an agent running as its caller holds no
 * permission there to call its tools.
 */
export const agentWarnings = (
  agent: ActionAgent | null | undefined
): ChannelWarning[] => {
  if (!agent || agent.runAs === 'agent') return [];
  if ((agent.toolBindings ?? []).length === 0) return [];
  return [
    {
      code: 'agent_without_tools',
      message: `Agent '${agent.publicId}' runs as its caller, and a channel has no caller to lend it permissions: it answers here without its tools. Set its \`run_as\` to \`agent\` with the \`policy_ids\` it needs.`,
    },
  ];
};
