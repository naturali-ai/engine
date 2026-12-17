import type { Tool } from 'ai';
import { jsonSchema, tool } from 'ai';
import createDebug from 'debug';

import { resolveOwnerActorDbId, servedMemoryOwner } from './actorOwnership';
import type { AgentAuthority } from './agentAuthority';
import { ownerProjectId, type TypedAgent } from './agentGenerationTypes';
import {
  KNOWLEDGE_BINDING_NAME,
  type KnowledgeConfig,
  mergeKnowledgeConfig,
  readKnowledgeConfig,
  WRITE_MEMORY_TOOL_NAME,
} from './agentKnowledgeConfig';
import {
  hasKnowledgeFilters,
  knowledgeScopes,
  resolveKnowledgePolicy,
} from './agentKnowledgeScopes';
import { NATIVE_PROPOSAL_PREFIX } from './agentToolApproval';
import type { ToolBinding } from './agentToolNames';
import { isAuthorizationDenial } from './authorizationDenial';
import type { EmbeddingBilling } from './embedding';
import type { CollectedGuardrail } from './guardrailCollection';
import { searchKnowledge } from './knowledge';
import { knowledgeMessage } from './knowledgeMessage';
import {
  type KnowledgeRetrieval,
  toKnowledgeRetrieval,
} from './knowledgeRetrievalRecord';
import type { KnowledgeSearchPolicy } from './knowledgeSearchPolicy';
import { loggableError } from './loggableError';
import { writeMemory } from './memories';
import { findMemoryStoreIamScope, memoryStoreTarget } from './memoryStores';
import { principalOfAuthority } from './principals';
import { agentReferences } from './resourceReferences';
import { projectSrn } from './srnNames';
import { errorToolResult } from './toolErrorRelay';
import {
  assertAllowedUnder,
  callerNamedAuthority,
  turnAuthority,
} from './turnAuthority';
import {
  meterNativeToolExecution,
  type ToolCallAttribution,
  withReleasingGuardrails,
} from './usageToolRecording';
import type { WorkAuthority } from './workAuthority';

const log = createDebug('naturali-engine:knowledge');

export const buildKnowledgeMessages = async (args: {
  storedConfig: KnowledgeConfig | null | undefined;
  /** The turn's policy, which the stored config reads under. */
  storedPolicy: KnowledgeSearchPolicy;
  /**
   * The generation's own `knowledge_config`, and the policy what it adds is
   * read under (`resolveKnowledgePolicy`).
   */
  requested?: { config: KnowledgeConfig; policy: KnowledgeSearchPolicy };
  projectIds?: number[];
  /**
   * The agent's own project and the turn — what the query embedding is billed
   * and attributed to.
   */
  embeddingBilling: EmbeddingBilling;
  messages: Array<{ role: string; content: unknown }>;
  /** The turn's end user: retrieval reads that actor's memories only. */
  actorId?: string;
  /** Labels each document result with the ref its citations name. */
  citesSources: boolean;
}): Promise<{
  messages: Array<{ role: string; content: string }>;
  /** What was injected, for the generation record. Null when nothing ran. */
  retrieval: KnowledgeRetrieval;
}> => {
  const config = mergeKnowledgeConfig({
    base: args.storedConfig,
    override: args.requested?.config,
  });
  if (!config) return { messages: [], retrieval: null };

  const lastUserMessage = [...args.messages].reverse().find((m) => {
    return m.role === 'user';
  });
  // The query is always the turn's own last user message. A generation with no
  // user-role string content contributes no query, and injects knowledge only
  // if the config carries explicit filters.
  const query =
    typeof lastUserMessage?.content === 'string'
      ? lastUserMessage.content
      : undefined;

  log(
    'buildKnowledgeMessages: query=%s memoryStoreIds=%o documentPaths=%o',
    query,
    config.memoryStoreIds,
    config.documentPaths
  );

  if (!query && !hasKnowledgeFilters(config)) {
    return { messages: [], retrieval: null };
  }

  const [scope, ...alsoScopes] = knowledgeScopes({
    merged: config,
    stored: args.storedConfig,
    storedPolicy: args.storedPolicy,
    requestedPolicy: args.requested?.policy,
  });
  if (!scope) return { messages: [], retrieval: null };

  const results = await searchKnowledge({
    projectIds: args.projectIds,
    embeddingBilling: args.embeddingBilling,
    query,
    ...scope,
    alsoScopes,
    owner: servedMemoryOwner(args.actorId),
    // The agent record spells the cosine floor `min_score`, which is exactly
    // what `minSimilarity` is.
    minSimilarity: config.minScore,
    rrfK: config.rrfK,
    recencyHalfLifeDays: config.recencyHalfLifeDays,
    limit: config.limit,
  });

  log('buildKnowledgeMessages: results count=%d', results.length);

  const retrieval = toKnowledgeRetrieval(results);
  if (results.length === 0) return { messages: [], retrieval };

  const message = knowledgeMessage({
    results,
    citesSources: args.citesSources,
  });
  log('buildKnowledgeMessages: injected %d results', results.length);

  return { messages: [message], retrieval };
};

/** The agent's own `knowledge_config` retrieval, and the request's over it. */
export const agentOwnKnowledge = async (args: {
  typedAgent: TypedAgent;
  generationId: string;
  resolvedMessages: Array<{ role: string; content: unknown }>;
  knowledgeConfig?: object;
  citesSources: boolean;
  authority: WorkAuthority | null;
  agentAuthority: AgentAuthority;
  actorId?: string;
  embeddingBilling: EmbeddingBilling;
}) => {
  const { typedAgent } = args;
  // The agent's own project (its owner's when shared), never the caller's
  // scope: a turn with no caller scope would otherwise search every project.
  const projectIds = [ownerProjectId(typedAgent)];
  const requestedConfig = readKnowledgeConfig(args.knowledgeConfig);
  const policyUnder = (authority: WorkAuthority | null) => {
    return resolveKnowledgePolicy({
      authority,
      projectIds,
      knowledgeProjectPublicId: (typedAgent.ownerProject ?? typedAgent.project)
        .publicId,
    });
  };
  return buildKnowledgeMessages({
    storedConfig: readKnowledgeConfig(typedAgent.knowledgeConfig),
    storedPolicy: await policyUnder(turnAuthority(args)),
    requested: requestedConfig
      ? {
          config: requestedConfig,
          policy: await policyUnder(callerNamedAuthority(args)),
        }
      : undefined,
    projectIds,
    embeddingBilling: args.embeddingBilling,
    messages: args.resolvedMessages,
    actorId: args.actorId,
    citesSources: args.citesSources,
  });
};

/**
 * A supersede retires an existing memory, so `write_memory` needs both
 * memory-write actions on the target store's memory collection, the name
 * `POST /memories` asks a create on, with the store's tags as condition inputs.
 */
const MEMORY_WRITE_ACTIONS = [
  'memories:CreateMemory',
  'memories:UpdateMemory',
] as const;

/**
 * The `tool_id` a held `write_memory` call is proposed under. The tool has no
 * row, so resolution recognises the call by this id and runs
 * {@link runApprovedWriteMemory} instead of `callTool`.
 */
export const WRITE_MEMORY_TOOL_ID = `${NATIVE_PROPOSAL_PREFIX}write_memory`;

const WRITE_MEMORY_PARAMETERS = {
  type: 'object' as const,
  properties: {
    content: {
      type: 'string' as const,
      description: 'The atomic fact to remember',
    },
  },
  required: ['content'],
};

type WriteMemoryAsAgentArgs = {
  writeMemoryStoreId: string;
  agentId: string;
  /** The turn this call belongs to — the origin every agent-written assertion records. */
  generationId: string | null;
  /** The agent's own project, the only one whose store it writes to. */
  projectId: number;
  authority: WorkAuthority | null;
  agentAuthority: AgentAuthority;
  /** The turn's end user, whose memory every write is. */
  actorId?: string;
};

/**
 * One agent write, under the turn's authority: the tool door and an approved
 * held call both run through it, so neither can write what the other could not.
 * `markExecuted` is the native-tool meter's: a refused write is not counted.
 */
const writeMemoryAsAgent = async (
  args: WriteMemoryAsAgentArgs & {
    content: string;
    markExecuted: () => void;
    /** Checked before the write starts; a started write runs to its end. */
    abortSignal?: AbortSignal;
  }
): Promise<Record<string, unknown>> => {
  // The store is resolved before the check because the check needs its SRN
  // and tags. It leaks nothing: the id comes from the agent's own
  // `knowledge_config`, not from the model.
  const memoryStore = await findMemoryStoreIamScope({
    id: args.writeMemoryStoreId,
    projectId: args.projectId,
  });
  if (!memoryStore) {
    return { error: `Memory store ${args.writeMemoryStoreId} not found` };
  }
  const { resource, context, systemTagBags } = memoryStoreTarget({
    projectPublicId: memoryStore.projectPublicId,
    memoryStoreId: args.writeMemoryStoreId,
    tags: memoryStore.tags,
    systemTags: memoryStore.systemTags,
    child: 'memory',
  });
  try {
    await assertAllowedUnder({
      authority: turnAuthority(args),
      checks: MEMORY_WRITE_ACTIONS.map((action) => {
        return {
          projectPublicId: memoryStore.projectPublicId,
          action,
          resource,
          context,
          systemTagBags,
        };
      }),
    });
  } catch (error) {
    if (!isAuthorizationDenial(error)) throw error;
    log('writeMemoryAsAgent: denied %o', loggableError(error));
    return errorToolResult(error);
  }
  const actorId = await resolveOwnerActorDbId({
    actorId: args.actorId,
    projectId: args.projectId,
    projectLabel: "the agent's project",
  });
  args.abortSignal?.throwIfAborted();
  args.markExecuted();
  const result = await writeMemory({
    memoryStoreId: memoryStore.id,
    actorId,
    content: args.content,
    // No `sourceConversationPublicId`: `Memory.source_id` is the pointer a
    // client may supply on a hand-written fact, and this tool has none to
    // give. Where the turn came from is on the assertion instead, as the
    // generation — which a conversation is reachable from.
    //
    // No thresholds either: the tool door always uses the store's
    // effective pair. An agent that could loosen the corpus's dedup policy
    // from the side would make the store-level default meaningless.
    assertion: {
      mechanism: 'tool',
      generationId: args.generationId,
      // The agent is the asserter on both agent doors. `startedBy` on the
      // generation names whoever asked for the turn, which is a different
      // question from who claimed the fact.
      principalType: 'agent',
      principalId: args.agentId,
      actsFor: args.authority?.actsFor ?? null,
    },
    embedAs: principalOfAuthority(turnAuthority(args)),
  });
  return { action: result.action, memoryId: result.entry.id };
};

const buildWriteMemoryTool = (
  args: WriteMemoryAsAgentArgs & { attribution: ToolCallAttribution }
): Tool => {
  const { attribution, ...writeArgs } = args;
  return tool({
    description:
      'Write a fact to memory. The system automatically deduplicates: creates a new memory, supersedes an existing one the fact has changed, or skips a duplicate.',
    inputSchema: jsonSchema<{ content: string }>(WRITE_MEMORY_PARAMETERS),
    execute: async (
      { content }: { content: string },
      options?: { abortSignal?: AbortSignal }
    ) => {
      return meterNativeToolExecution({
        meter: {
          projectId: args.projectId,
          toolId: WRITE_MEMORY_TOOL_ID,
          attribution,
        },
        run: (markExecuted) => {
          return writeMemoryAsAgent({
            ...writeArgs,
            content,
            markExecuted,
            abortSignal: options?.abortSignal,
          });
        },
      });
    },
  });
};

/** Why `input` cannot be a `write_memory` call, or `null` when it can. */
export const writeMemoryInputError = (
  input: Record<string, unknown>
): string | null => {
  const { content } = input;
  if (typeof content !== 'string' || content.trim() === '') {
    return 'write_memory needs a non-empty string `content`.';
  }
  return null;
};

/**
 * Runs a held `write_memory` call a human approved. The store is the one the
 * agent's `knowledge_config` names now, under the proposing turn's authority
 * with the agent's `policy_ids` as they stand now — the approver decided
 * whether the fact is written, not where or as whom.
 */
export const runApprovedWriteMemory = async (args: {
  /** The proposing agent as it stands now; null once it is gone. */
  agent: { publicId: string; knowledgeConfig: unknown } | null;
  generationId: string | null;
  projectId: number;
  authority: WorkAuthority | null;
  agentAuthority: AgentAuthority;
  actorId?: string;
  /** The frozen or edited arguments. */
  input: Record<string, unknown>;
  markExecuted: () => void;
}): Promise<Record<string, unknown>> => {
  log('runApprovedWriteMemory: agentId=%s', args.agent?.publicId);
  const writeMemoryStoreId =
    args.agent &&
    readKnowledgeConfig(args.agent.knowledgeConfig)?.writeMemoryStoreId;
  if (!args.agent || !writeMemoryStoreId) {
    return {
      error: 'The agent no longer exists or names no write_memory store.',
    };
  }
  const inputError = writeMemoryInputError(args.input);
  if (inputError) return { error: inputError };
  return writeMemoryAsAgent({
    writeMemoryStoreId,
    agentId: args.agent.publicId,
    generationId: args.generationId,
    projectId: args.projectId,
    authority: args.authority,
    agentAuthority: args.agentAuthority,
    actorId: args.actorId,
    // Checked by `writeMemoryInputError` just above.
    content: args.input.content as string,
    markExecuted: args.markExecuted,
  });
};

/**
 * What an approver must hold to edit a held `write_memory` call: an edit
 * authors the fact the agent writes, so it needs both memory-write actions on
 * the memory collection of the store the agent writes to now, as the write
 * itself does. With no store to name, only a project-wide grant covers it.
 */
export const writeMemoryEditChecks = async (args: {
  agentId: string | null;
  projectId: number;
  projectPublicId: string;
}): Promise<
  Array<{ action: string; resource: string; context: Record<string, string> }>
> => {
  const agent = args.agentId
    ? await agentReferences.find({
        id: args.agentId,
        projectId: args.projectId,
        reach: 'project',
      })
    : null;
  const writeMemoryStoreId =
    agent && readKnowledgeConfig(agent.knowledgeConfig)?.writeMemoryStoreId;
  const memoryStore = writeMemoryStoreId
    ? await findMemoryStoreIamScope({
        id: writeMemoryStoreId,
        projectId: args.projectId,
      })
    : null;
  log(
    'writeMemoryEditChecks: store=%s',
    memoryStore ? writeMemoryStoreId : '*'
  );
  const { resource, context, systemTagBags } =
    memoryStore && writeMemoryStoreId
      ? memoryStoreTarget({
          projectPublicId: args.projectPublicId,
          memoryStoreId: writeMemoryStoreId,
          tags: memoryStore.tags,
          systemTags: memoryStore.systemTags,
          child: 'memory',
        })
      : {
          resource: projectSrn({
            projectId: args.projectPublicId,
            type: 'memory_store',
          }),
          context: {},
          systemTagBags: undefined,
        };
  return MEMORY_WRITE_ACTIONS.map((action) => {
    return { action, resource, context, systemTagBags };
  });
};

/**
 * The `write_memory` binding when the agent's knowledge config names a write
 * target. It merges with the bound tools like any other binding, so a bound
 * tool resolving to `write_memory` is offered beside it, never replaced.
 */
export const buildKnowledgeBindings = (args: {
  agentId: string;
  generationId: string;
  projectId: number;
  typedAgent: TypedAgent;
  authority: WorkAuthority | null;
  agentAuthority: AgentAuthority;
  actorId?: string;
  /** The project and agent guardrails; the binding has no tool-scope ones. */
  baseGuardrails: CollectedGuardrail[];
}): ToolBinding[] => {
  const knowledgeConfig = readKnowledgeConfig(args.typedAgent.knowledgeConfig);
  if (!knowledgeConfig?.writeMemoryStoreId) return [];
  return [
    {
      bindingName: KNOWLEDGE_BINDING_NAME,
      tools: {
        [WRITE_MEMORY_TOOL_NAME]: buildWriteMemoryTool({
          writeMemoryStoreId: knowledgeConfig.writeMemoryStoreId,
          agentId: args.agentId,
          generationId: args.generationId,
          projectId: args.projectId,
          authority: args.authority,
          agentAuthority: args.agentAuthority,
          actorId: args.actorId,
          // A call runs only once every guardrail gating it released it.
          attribution: withReleasingGuardrails({
            attribution: {
              generationId: args.generationId,
              agentId: args.agentId,
            },
            guardrailIds: args.baseGuardrails.map((guardrail) => {
              return guardrail.guardrailId;
            }),
          }),
        }),
      },
      gate: {
        toolId: WRITE_MEMORY_TOOL_ID,
        toolType: 'native',
        toolName: WRITE_MEMORY_TOOL_NAME,
        toolGuardrails: [],
        // Its result is the platform's own receipt of the write.
        trustedOutput: true,
        rawParameters: WRITE_MEMORY_PARAMETERS,
      },
    },
  ];
};
