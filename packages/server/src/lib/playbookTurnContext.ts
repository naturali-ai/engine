import { PUBLIC_ID_PREFIXES } from '@naturali/engine-postgresdb';
import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { servedMemoryOwner } from './actorOwnership';
import { currentActorId } from './actorResolution';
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
import { nodeKnowledgeConfig } from './playbookKnowledge';
import { deniedKnowledgeNote } from './playbookKnowledgeGrant';
import { outsideCaseChanges, standingChanges } from './playbookTurnCaseChanges';
import {
  askingFirst,
  type TurnCase,
  turnCasesText,
} from './playbookTurnCaseText';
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

const sessionDbIdOf = async (
  sessionId: string | null | undefined
): Promise<number | null> => {
  if (!sessionId) return null;
  const session = await db.Session.findOne({
    where: { publicId: sessionId },
    attributes: ['id'],
  });
  return (session?.id as number | undefined) ?? null;
};

/** The cases the turn's messages name, those the session wrote and the one it works on. */
const touchedCases = async (args: {
  messages: Array<{ role: string; content: unknown }>;
  sessionDbId: number | null;
  actorId: string;
}): Promise<PlaybookCaseRow[]> => {
  const named = [
    ...new Set(JSON.stringify(args.messages).match(CASE_ID_PATTERN) ?? []),
  ];
  const written =
    args.sessionDbId === null
      ? []
      : await db.PlaybookEntry.findAll({
          where: { sessionId: args.sessionDbId },
          attributes: ['caseId'],
          group: ['caseId'],
        });
  const session =
    args.sessionDbId === null
      ? null
      : await db.Session.findByPk(args.sessionDbId, {
          attributes: ['playbookCaseId'],
        });
  const sessionIds = [
    ...written.map((entry) => {
      return entry.caseId;
    }),
    ...(session?.playbookCaseId ? [session.playbookCaseId] : []),
  ];
  if (named.length === 0 && sessionIds.length === 0) return [];
  return (await db.PlaybookCase.findAll({
    where: {
      [Op.or]: [{ publicId: named }, { id: sessionIds }],
    },
    include: [
      { model: db.Project, as: 'project' },
      { model: db.Playbook, as: 'playbook' },
      {
        model: db.Actor,
        as: 'actor',
        attributes: ['publicId'],
        where: { publicId: await currentActorId(args.actorId) },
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

/** The cases the turn works on and may read, the ones that ask first. */
const turnCases = async (args: {
  authority: WorkAuthority | null;
  messages: Array<{ role: string; content: unknown }>;
  sessionId?: string | null;
  actorId: string;
}): Promise<TurnCase[]> => {
  const sessionDbId = await sessionDbIdOf(args.sessionId);
  const rows = await touchedCases({
    messages: args.messages,
    sessionDbId,
    actorId: args.actorId,
  });
  const changes = await outsideCaseChanges({
    sessionDbId,
    caseDbIds: rows.map((row) => {
      return row.id as number;
    }),
  });
  const readable = readableBy(args.authority);
  const cases: TurnCase[] = [];
  for (const row of rows) {
    if (!(await readable(row))) continue;
    const frontier = await playbookCaseFrontier({ caseDbId: row.id as number });
    cases.push({
      row,
      changes: standingChanges({
        changes: changes.get(row.id as number) ?? [],
        views: frontier.views,
      }),
      ...frontier,
    });
  }
  log('turnCases: touched=%d readable=%d', rows.length, cases.length);
  return askingFirst(cases);
};

/** The cases' instructions, then the knowledge their grants deny. */
const systemText = (args: {
  frontiers: TurnCase[];
  denied: Parameters<typeof deniedKnowledgeNote>[0];
}): string | null => {
  const parts = [
    turnCasesText(args.frontiers),
    deniedKnowledgeNote(args.denied),
  ].filter((text): text is string => {
    return text !== null;
  });
  return parts.length === 0 ? null : parts.join('\n\n');
};

/** Each frontier node's knowledge, the node's merged over its playbook's. */
const frontierConfigs = (frontier: TurnCase): KnowledgeConfig[] => {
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
  frontier: TurnCase;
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
  frontiers: TurnCase[];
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
              playbook: row.playbook,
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
 * case's frontier and its playbook, where a case that requires nothing stands,
 * what others changed in it since the session's last answer,
 * and one knowledge search over the frontier nodes' knowledge, read under each
 * playbook version's policies.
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

  const frontiers = await turnCases({ ...args, actorId });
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
