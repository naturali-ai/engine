import { PUBLIC_ID_PREFIXES } from '@naturali/engine-postgresdb';
import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { servedMemoryOwner } from './actorOwnership';
import type { TypedAgent } from './agentGenerationTypes';
import {
  type KnowledgeConfig,
  readKnowledgeConfig,
} from './agentKnowledgeConfig';
import {
  hasKnowledgeFilters,
  knowledgeScopes,
  resolveKnowledgePolicy,
} from './agentKnowledgeScopes';
import { readAgentToolBindings, splitToolBindings } from './agentToolBindings';
import type { EmbeddingBilling } from './embedding';
import { type KnowledgeScope, searchKnowledge } from './knowledge';
import { knowledgeMessage } from './knowledgeMessage';
import {
  type KnowledgeRetrievalEntry,
  toKnowledgeRetrieval,
} from './knowledgeRetrievalRecord';
import { playbookCaseFrontier } from './playbookCaseReads';
import type { PlaybookCaseRow } from './playbookCaseStore';
import type { PlaybookDefinition } from './playbookDefinition';
import { nodeKnowledgeConfig } from './playbookKnowledge';
import { deniedKnowledgeNote } from './playbookKnowledgeGrant';
import { missingInstructions } from './playbookMissingInstructions';
import { DEFAULT_KNOWLEDGE_SEARCH_TOP_K } from './requestBounds';
import { resourceWorkAuthority } from './resourceWork';
import { projectSrn } from './srnNames';
import { resourceTagCheck } from './tags';
import { authUserUnder } from './turnAuthority';
import { forWork, type WorkAuthority } from './workAuthority';

const log = createDebug('naturali-engine:playbookTurnContext');

/** The case action whose binding turns the context on. */
const CASE_MISSING_ACTION = 'get-playbook-case-missing';

/** At most this many of the session's cases, most recently changed first. */
export const MAX_TURN_CASES = 10;

/** At most this many knowledge results a turn's cases inject. */
export const MAX_TURN_CASE_KNOWLEDGE = 50;

/** At most this many characters of case instructions a turn injects. */
export const MAX_TURN_CASE_INSTRUCTIONS = 20_000;

const CASE_ID_PATTERN = new RegExp(
  `${PUBLIC_ID_PREFIXES.playbookCase}[0-9A-Za-z]{16}`,
  'g'
);

const offersCaseMissing = async (typedAgent: TypedAgent): Promise<boolean> => {
  const { toolIds } = splitToolBindings(readAgentToolBindings(typedAgent));
  if (toolIds.length === 0) return false;
  const tools = await db.Tool.findAll({
    where: { publicId: toolIds, type: 'builtin' },
    attributes: ['actions', 'deniedActions'],
  });
  return tools.some((tool) => {
    return (
      (tool.actions === null || tool.actions.includes(CASE_MISSING_ACTION)) &&
      !(tool.deniedActions ?? []).includes(CASE_MISSING_ACTION)
    );
  });
};

/** The cases the turn's messages name and those the session wrote. */
const touchedCases = async (args: {
  messages: Array<{ role: string; content: unknown }>;
  sessionId?: string | null;
  actorId: string;
}): Promise<PlaybookCaseRow[]> => {
  const named = [
    ...new Set(JSON.stringify(args.messages).match(CASE_ID_PATTERN) ?? []),
  ];
  const session = args.sessionId
    ? await db.Session.findOne({
        where: { publicId: args.sessionId },
        attributes: ['id'],
      })
    : null;
  const written = session
    ? await db.PlaybookEntry.findAll({
        where: { sessionId: session.id },
        attributes: ['caseId'],
        group: ['caseId'],
      })
    : [];
  const writtenIds = written.map((entry) => {
    return entry.caseId;
  });
  if (named.length === 0 && writtenIds.length === 0) return [];
  return (await db.PlaybookCase.findAll({
    where: {
      [Op.or]: [{ publicId: named }, { id: writtenIds }],
    },
    include: [
      { model: db.Project, as: 'project' },
      { model: db.Playbook, as: 'playbook' },
      {
        model: db.Actor,
        as: 'actor',
        attributes: ['publicId'],
        where: { publicId: args.actorId },
        required: true,
      },
    ],
    order: [['updatedAt', 'DESC']],
    limit: MAX_TURN_CASES,
  })) as PlaybookCaseRow[];
};

/** Whether the turn may read the case's missing read, as the API would. */
const readableBy = (authority: WorkAuthority | null) => {
  const authUser = authUserUnder(authority);
  return async (row: PlaybookCaseRow): Promise<boolean> => {
    const user = await authUser;
    if (!user) return false;
    const projectPublicId = row.project.publicId;
    return user.isAllowed({
      projectPublicId,
      action: 'playbooks:GetPlaybookCaseMissing',
      resource: projectSrn({
        projectId: projectPublicId,
        type: 'playbook_case',
        parent: { type: 'playbook', id: row.playbook.publicId },
        id: row.publicId,
      }),
      // A playbook carries no tags, so its cases' checks read none.
      ...resourceTagCheck({
        resourceType: 'playbook_case',
        tags: null,
        systemTags: null,
      }),
    });
  };
};

type CaseFrontier = {
  row: PlaybookCaseRow;
  nodes: { case_id: string; node_id: string }[];
  definitions: Map<string, PlaybookDefinition>;
};

const instructionsText = (frontiers: CaseFrontier[]): string | null => {
  const sections = frontiers.map(({ row, nodes, definitions }) => {
    const lines = missingInstructions({
      caseId: row.publicId,
      waves: [nodes],
      definitions,
    }).map((instruction) => {
      const where = instruction.node_id
        ? `node ${instruction.node_id}`
        : 'playbook';
      return `[${instruction.case_id} ${where}]\n${instruction.text}`;
    });
    const next = nodes
      .map((node) => {
        return `${node.case_id}/${node.node_id}`;
      })
      .join(', ');
    return [
      `Case ${row.publicId} (playbook ${row.playbook.name}, subject ${row.subject}) needs now: ${next}`,
      ...lines,
    ].join('\n\n');
  });
  if (sections.length === 0) return null;
  const text =
    'The playbook cases this conversation works on, what each needs now, ' +
    'and the instructions to follow while you work on them:\n\n' +
    `<playbook_cases>\n${sections.join('\n\n')}\n</playbook_cases>`;
  return text.length > MAX_TURN_CASE_INSTRUCTIONS
    ? `${text.slice(0, MAX_TURN_CASE_INSTRUCTIONS)}\n[truncated]`
    : text;
};

/** The cases' instructions, then the knowledge their grants deny. */
const systemText = (args: {
  frontiers: CaseFrontier[];
  denied: Parameters<typeof deniedKnowledgeNote>[0];
}): string | null => {
  const parts = [
    instructionsText(args.frontiers),
    deniedKnowledgeNote(args.denied),
  ].filter((text): text is string => {
    return text !== null;
  });
  return parts.length === 0 ? null : parts.join('\n\n');
};

/** Each frontier node's knowledge, the node's merged over its playbook's. */
const frontierConfigs = (frontier: CaseFrontier): KnowledgeConfig[] => {
  return frontier.nodes.flatMap((node) => {
    const definition = frontier.definitions.get(node.case_id);
    const declared = definition?.nodes.find((candidate) => {
      return candidate.id === node.node_id;
    });
    const config = readKnowledgeConfig(
      nodeKnowledgeConfig({
        playbook: definition?.knowledge,
        node: declared?.knowledge,
      })
    );
    return config ? [config] : [];
  });
};

/**
 * One case's scopes, under the policies its playbook version runs under;
 * `denied` when those policies let it read nothing it declares.
 */
const caseScopes = async (args: {
  /** The case's actor: only the session actor's cases are read. */
  actorId: string;
  frontier: CaseFrontier;
  configs: KnowledgeConfig[];
  query?: string;
}): Promise<{ scopes: KnowledgeScope[]; denied: boolean }> => {
  const searched = args.configs.filter((config) => {
    return args.query !== undefined || hasKnowledgeFilters(config);
  });
  if (searched.length === 0) return { scopes: [], denied: false };
  const { row } = args.frontier;
  // The grant the case's executors run under: its pinned version's.
  const version = await db.PlaybookVersion.findOne({
    where: { playbookId: row.playbookId, version: row.playbookVersion },
    attributes: ['publicId'],
    rejectOnEmpty: true,
  });
  const authority = {
    ...forWork({
      authority: await resourceWorkAuthority({
        carrier: 'playbookVersions',
        id: version.publicId,
        projectId: row.projectId,
        startedBy: null,
        starts: [],
      }),
      work: row.publicId,
    }),
    actor: args.actorId,
  };
  const policy = await resolveKnowledgePolicy({
    authority,
    projectIds: [row.projectId],
    knowledgeProjectPublicId: row.project.publicId,
  });
  if (policy.forbidden) {
    log('caseScopes: case=%s knowledge denied', row.publicId);
    return { scopes: [], denied: true };
  }
  const scopes = searched.flatMap((config) => {
    return knowledgeScopes({
      merged: config,
      stored: config,
      storedPolicy: policy,
    });
  });
  return { scopes, denied: false };
};

/** Every case's scopes, and the cases whose grant denies their knowledge. */
const frontierScopes = async (args: {
  actorId: string;
  frontiers: CaseFrontier[];
  configs: KnowledgeConfig[][];
  query?: string;
}) => {
  const read = await Promise.all(
    args.frontiers.map((frontier, index) => {
      return caseScopes({ ...args, frontier, configs: args.configs[index] });
    })
  );
  return {
    scopes: read.flatMap(({ scopes }) => {
      return scopes;
    }),
    denied: args.frontiers.flatMap(({ row }, index) => {
      return read[index].denied
        ? [
            {
              caseId: row.publicId,
              playbook: row.playbook.name,
              version: row.playbookVersion,
            },
          ]
        : [];
    }),
  };
};

const turnLimit = (configs: KnowledgeConfig[]): number => {
  const limits = configs.map((config) => {
    return config.limit ?? DEFAULT_KNOWLEDGE_SEARCH_TOP_K;
  });
  return Math.min(Math.max(...limits), MAX_TURN_CASE_KNOWLEDGE);
};

/** The loosest `min_score` the frontier declares; none when one declares none. */
const turnMinScore = (configs: KnowledgeConfig[]): number | undefined => {
  const scores = configs.map((config) => {
    return config.minScore;
  });
  if (
    scores.some((score) => {
      return score === undefined;
    })
  ) {
    return undefined;
  }
  return Math.min(...(scores as number[]));
};

const lastUserQuery = (
  messages: Array<{ role: string; content: unknown }>
): string | undefined => {
  const last = [...messages].reverse().find((message) => {
    return message.role === 'user';
  });
  return typeof last?.content === 'string' ? last.content : undefined;
};

/**
 * What a turn of an agent bound to a case tool starts with: for the session
 * actor's cases the turn names or the session wrote, the instructions of each
 * case's frontier and its playbook, and one knowledge search over the
 * frontier nodes' knowledge, read under each playbook version's policies.
 */
export const buildPlaybookCaseContext = async (args: {
  typedAgent: TypedAgent;
  authority: WorkAuthority | null;
  messages: Array<{ role: string; content: unknown }>;
  sessionId?: string | null;
  actorId?: string;
  embeddingBilling: EmbeddingBilling;
  citesSources: boolean;
  firstCitationIndex: number;
}): Promise<{
  system: string | null;
  messages: Array<{ role: 'user'; content: string }>;
  retrieval: KnowledgeRetrievalEntry[];
}> => {
  const none = { system: null, messages: [], retrieval: [] };
  const { actorId } = args;
  if (!actorId || !(await offersCaseMissing(args.typedAgent))) return none;

  const rows = await touchedCases({ ...args, actorId });
  const readable = readableBy(args.authority);
  const frontiers: CaseFrontier[] = [];
  for (const row of rows) {
    if (!(await readable(row))) continue;
    const frontier = await playbookCaseFrontier({ caseDbId: row.id as number });
    if (frontier.nodes.length > 0) frontiers.push({ row, ...frontier });
  }
  log(
    'buildPlaybookCaseContext: cases=%d frontiers=%d',
    rows.length,
    frontiers.length
  );
  if (frontiers.length === 0) return none;

  const query = lastUserQuery(args.messages);
  const configs = frontiers.map(frontierConfigs);
  const { scopes, denied } = await frontierScopes({
    frontiers,
    configs,
    query,
    actorId,
  });
  const allConfigs = configs.flat();
  const [scope, ...alsoScopes] = scopes;
  const results = scope
    ? await searchKnowledge({
        projectIds: [
          ...new Set(
            frontiers.map(({ row }) => {
              return row.projectId;
            })
          ),
        ],
        embeddingBilling: args.embeddingBilling,
        query,
        ...scope,
        alsoScopes,
        owner: servedMemoryOwner(actorId),
        minSimilarity: turnMinScore(allConfigs),
        limit: turnLimit(allConfigs),
      })
    : [];

  return {
    system: systemText({ frontiers, denied }),
    messages:
      results.length === 0
        ? []
        : [
            knowledgeMessage({
              results,
              citesSources: args.citesSources,
              firstIndex: args.firstCitationIndex,
            }),
          ],
    retrieval: toKnowledgeRetrieval(results),
  };
};

/**
 * The agent's own knowledge injection followed by its cases' context: the
 * cases' instructions first, as system text, and their results numbered on
 * from the agent's for citation.
 */
export const withPlaybookCaseContext = async (
  args: Omit<
    Parameters<typeof buildPlaybookCaseContext>[0],
    'firstCitationIndex'
  > & {
    knowledge: {
      messages: Array<{ role: string; content: string }>;
      retrieval: KnowledgeRetrievalEntry[] | null;
    };
  }
): Promise<{
  messages: Array<{ role: string; content: string }>;
  retrieval: KnowledgeRetrievalEntry[] | null;
}> => {
  const { knowledge } = args;
  const cases = await buildPlaybookCaseContext({
    ...args,
    firstCitationIndex: knowledge.retrieval?.length ?? 0,
  });
  return {
    messages: [
      ...(cases.system ? [{ role: 'system', content: cases.system }] : []),
      ...knowledge.messages,
      ...cases.messages,
    ],
    retrieval:
      knowledge.retrieval === null && cases.retrieval.length === 0
        ? null
        : [...(knowledge.retrieval ?? []), ...cases.retrieval],
  };
};
