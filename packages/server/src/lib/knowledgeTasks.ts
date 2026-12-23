import {
  taskSearchSizeSql,
  taskSearchVectorSql,
} from '@naturali/engine-postgresdb';
import { hasPolicyConstraints } from '@ttoss/iam-postgresdb';
import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { getTextSearchConfig, withLexicalDegrade } from './knowledgeLexical';
import type {
  SearchCandidates,
  SearchProbe,
  SearchSignals,
  SignalCandidate,
} from './knowledgeRanking';
import { projectScopeWhere } from './projectScope';
import {
  compileStructuredWhere,
  type StructuredFilter,
} from './structuredFilter';
import { taskSearchTexts } from './taskSearchIndex';
import { attachDistances, searchByVector } from './vectorSearch';

const log = createDebug('naturali-engine:knowledgeTasks');

/** A task as knowledge search answers it: what finds it, never its payload. */
export type TaskKnowledgeResult = {
  source_type: 'task';
  task_id: string;
  project_id?: string;
  workflow_id?: string;
  title: string;
  state: string;
  status: 'open' | 'closed';
  /** The title or payload string the search matched, cut around the match. */
  snippet: string;
  /** See `KnowledgeResult`: fused ranking, ordering only. */
  score?: number;
  signals?: SearchSignals;
  similarity_score?: number;
  created_at: Date;
  updated_at: Date;
};

/** Which tasks one search reaches, and the policy bounding them. */
export type TaskSearchConfig = {
  /** `tasks:GetTask` compiled over the `Task` alias. */
  policyWhere: Record<string, unknown>;
  metadata?: StructuredFilter;
  /** Tasks that may not be a result: a probe's own source. */
  excludeTaskIds?: string[];
  minSimilarity?: number;
  limit: number;
};

const TASK_ALIAS = 'Task';
const TASK_METADATA_COLUMN = `${TASK_ALIAS}.metadata`;
const EMBEDDING_COLUMN = '"searchEmbedding"."embedding"';
const SNIPPET_CHARS = 200;

type TaskRow = InstanceType<(typeof db)['Task']> & {
  project?: InstanceType<(typeof db)['Project']>;
  workflow?: InstanceType<(typeof db)['Workflow']>;
};

const queryTerms = (text: string | undefined): string[] => {
  return (text ?? '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}_]+/u)
    .filter((term) => {
      return term.length > 0 && term !== 'or';
    });
};

const around = (text: string, index: number): string => {
  if (text.length <= SNIPPET_CHARS) return text;
  const start = Math.max(0, Math.min(index - 40, text.length - SNIPPET_CHARS));
  return text.slice(start, start + SNIPPET_CHARS);
};

/** The first text holding a query term, else the title. */
const snippetOf = (task: TaskRow, query: string | undefined): string => {
  const texts = taskSearchTexts({ title: task.title, payload: task.payload });
  const terms = queryTerms(query);
  for (const text of texts) {
    const lower = text.toLowerCase();
    for (const term of terms) {
      const index = lower.indexOf(term);
      if (index >= 0) return around(text, index);
    }
  }
  return around(texts[0], 0);
};

const readSimilarity = (task: TaskRow): number | undefined => {
  const distance = task.getDataValue('distance') as number | null | undefined;
  if (distance === undefined || distance === null) return undefined;
  return 1 - distance;
};

/** `score` and `signals` are the fusion step's. */
const mapTaskResult = (
  task: TaskRow,
  query: string | undefined
): TaskKnowledgeResult => {
  const similarity = readSimilarity(task);
  return {
    source_type: 'task',
    task_id: task.publicId,
    project_id: task.project?.publicId,
    workflow_id: task.workflow?.publicId,
    title: task.title,
    state: task.state,
    status: task.status,
    snippet: snippetOf(task, query),
    ...(similarity === undefined ? {} : { similarity_score: similarity }),
    created_at: task.createdAt,
    updated_at: task.updatedAt,
  };
};

const baseWhere = (args: {
  projectIds?: number[];
  config: TaskSearchConfig;
}): Record<symbol, unknown[]> => {
  const { config } = args;
  return {
    [Op.and]: [
      projectScopeWhere({ projectIds: args.projectIds }),
      ...(hasPolicyConstraints(config.policyWhere) ? [config.policyWhere] : []),
      ...(config.excludeTaskIds && config.excludeTaskIds.length > 0
        ? [{ publicId: { [Op.notIn]: config.excludeTaskIds } }]
        : []),
      ...compileStructuredWhere({
        filter: config.metadata,
        column: TASK_METADATA_COLUMN,
      }),
    ],
  };
};

/** The joins a task's policy and its result read. */
const taskJoins = () => {
  return [
    { model: db.Project, as: 'project' },
    { model: db.Workflow, as: 'workflow' },
  ];
};

const findByVector = async (args: {
  where: Record<symbol, unknown[]>;
  embedding: number[];
  limit: number;
}): Promise<TaskRow[]> => {
  const rows = await searchByVector({
    column: EMBEDDING_COLUMN,
    embedding: args.embedding,
    limit: args.limit,
    find: (options) => {
      return db.Task.findAll({
        where: args.where,
        include: [
          ...taskJoins(),
          {
            model: db.TaskEmbedding,
            as: 'searchEmbedding',
            required: true,
            attributes: [],
          },
        ],
        ...options,
      });
    },
  });
  return rows as TaskRow[];
};

/**
 * Matches the expression `tasks_search_lexical_gin_idx` is built over; both
 * the configuration and the query text reach SQL escaped.
 */
const findByLexical = async (args: {
  where: Record<symbol, unknown[]>;
  embedding: number[] | undefined;
  text: string;
  limit: number;
}): Promise<TaskRow[]> => {
  const config = db.sequelize.escape(getTextSearchConfig());
  const vector = taskSearchVectorSql({ config, qualifier: TASK_ALIAS });
  const tsQuery = `websearch_to_tsquery(${config}::regconfig, ${db.sequelize.escape(args.text)})`;
  const rank = db.sequelize.literal(`ts_rank_cd(${vector}, ${tsQuery})`);
  const match = db.sequelize.literal(
    `${vector} @@ ${tsQuery} AND ${taskSearchSizeSql({ qualifier: TASK_ALIAS })}`
  );
  const rows = await withLexicalDegrade({
    source: 'tasks',
    run: async ({ transaction }) => {
      const matches = await db.Task.findAll({
        where: { [Op.and]: [args.where, match] },
        attributes: { include: [[rank, 'lexicalRank']] },
        include: taskJoins(),
        order: [[rank, 'DESC']],
        subQuery: false,
        limit: args.limit,
        transaction,
      });
      return attachDistances({
        rows: matches,
        table: 'task_embeddings',
        keyOf: (task) => {
          return task.id as number;
        },
        embedding: args.embedding,
        transaction,
      });
    },
  });
  return rows as TaskRow[];
};

/** The task source's shard of each signal; a search without a probe reads none. */
export const resolveTaskSearchLists = async (args: {
  projectIds?: number[];
  probe: SearchProbe;
  config: TaskSearchConfig;
}): Promise<SearchCandidates<TaskKnowledgeResult>> => {
  const { probe, config } = args;
  log(
    'resolveTaskSearchLists: projectIds=%o text=%s vector=%s',
    args.projectIds,
    probe.text,
    Boolean(probe.embedding)
  );
  const where = baseWhere({ projectIds: args.projectIds, config });

  const [vector, lexical] = await Promise.all([
    probe.embedding
      ? findByVector({
          where,
          embedding: probe.embedding,
          limit: config.limit,
        })
      : Promise.resolve([]),
    probe.text
      ? findByLexical({
          where,
          embedding: probe.embedding,
          text: probe.text,
          limit: config.limit,
        })
      : Promise.resolve([]),
  ]);

  const toVector = (task: TaskRow): SignalCandidate<TaskKnowledgeResult> => {
    return {
      item: mapTaskResult(task, probe.text),
      signal: readSimilarity(task) ?? 0,
    };
  };
  const toLexical = (task: TaskRow): SignalCandidate<TaskKnowledgeResult> => {
    return {
      item: mapTaskResult(task, probe.text),
      signal: parseFloat(
        (task.getDataValue('lexicalRank') as string | undefined) ?? '0'
      ),
    };
  };
  const { minSimilarity } = config;
  return {
    ranked: true,
    vector: vector.map(toVector).filter((candidate) => {
      return minSimilarity === undefined || candidate.signal >= minSimilarity;
    }),
    lexical: lexical.map(toLexical),
  };
};
