import createDebug from 'debug';

import type { AuthUser } from '../Context';
import { db } from '../db';
import { DomainError } from '../errors';
import type { ApprovalSourceType } from './decisionApprovals';
import { workLineage, workReachesCase } from './playbookSelfWrite';
import { parseWorkAuthority } from './workAuthority';

const log = createDebug('naturali-engine:decisions');

/** The work making a request in process, or the tool call it writes on behalf of. */
type AnsweringWork = {
  /** Runs, tasks, cases and executions the request drives. */
  works: string[];
  /** The generations making the request. */
  generations: string[];
  /** Each generation's continuation chain root. */
  chainRoots: string[];
};

const present = (values: (string | null | undefined)[]): string[] => {
  return [
    ...new Set(
      values.filter((value): value is string => {
        return typeof value === 'string' && value.length > 0;
      })
    ),
  ];
};

/**
 * A generation's chain root and the work its root stores: a continuation
 * drives the decision that resumed it, while its root still names the run,
 * task or case that started the chain.
 */
const generationChains = async (
  ids: string[]
): Promise<{ roots: string[]; works: string[] }> => {
  if (ids.length === 0) return { roots: [], works: [] };
  const rows = await db.Generation.findAll({
    where: { publicId: ids },
    attributes: ['publicId', 'rootGenerationId'],
  });
  const rootOf = new Map(
    rows.map((row) => {
      return [row.publicId, row.rootGenerationId ?? row.publicId];
    })
  );
  const roots = present(
    ids.map((id) => {
      return rootOf.get(id) ?? id;
    })
  );
  const rootRows = await db.Generation.findAll({
    where: { publicId: roots },
    attributes: ['authority'],
  });
  return {
    roots,
    works: present(
      rootRows.map((row) => {
        return parseWorkAuthority(row.authority)?.work;
      })
    ),
  };
};

const answeringWorkOf = async (
  authUser: AuthUser
): Promise<AnsweringWork | null> => {
  const { onBehalfOf } = authUser;
  const works = present([authUser.work?.work, onBehalfOf?.work_id]);
  const generations = present([
    authUser.fromGeneration,
    onBehalfOf?.generation_id,
    ...works,
  ]);
  if (works.length === 0 && generations.length === 0) return null;
  const chains = await generationChains(generations);
  return {
    works: present([...works, ...chains.works]),
    generations,
    chainRoots: chains.roots,
  };
};

type HoldsAnswering = (args: {
  sourceId: string;
  answering: AnsweringWork;
}) => Promise<boolean>;

const someAsync = async (
  values: string[],
  test: (value: string) => Promise<boolean>
): Promise<boolean> => {
  for (const value of values) {
    if (await test(value)) return true;
  }
  return false;
};

/**
 * Whether a decision's source is the work answering it, per source type: a
 * new source type states its answer here or fails typecheck.
 */
const HOLDS_ANSWERING: Record<ApprovalSourceType, HoldsAnswering> = {
  generation: async ({ sourceId, answering }) => {
    const { roots } = await generationChains([sourceId]);
    return roots.some((root) => {
      return answering.chainRoots.includes(root);
    });
  },
  orchestration_run: ({ sourceId, answering }) => {
    return someAsync(answering.works, async (work) => {
      return (await workLineage({ work })).includes(sourceId);
    });
  },
  task: async ({ sourceId, answering }) => {
    return answering.works.includes(sourceId);
  },
  playbook_case: async ({ sourceId, answering }) => {
    const row = await db.PlaybookCase.findOne({
      where: { publicId: sourceId },
      attributes: ['id'],
    });
    if (!row) return false;
    const works = present([...answering.works, ...answering.generations]);
    return someAsync(works, (work) => {
      return workReachesCase({ caseDbId: row.id as number, work });
    });
  },
};

const isSourceType = (type: string): type is ApprovalSourceType => {
  return Object.hasOwn(HOLDS_ANSWERING, type);
};

/** A decision and the work it holds; `source` is null when it holds none. */
export type SourcedDecision = {
  id: string;
  source: { type: string; id: string } | null;
};

/**
 * Whether the caller is the work a decision holds: the generation chain whose
 * call or question it holds, the run, the task, or the case (or a case
 * reading it).
 */
export const isSelfAnswer = async (args: {
  authUser: AuthUser;
  decision: SourcedDecision;
}): Promise<boolean> => {
  const { source } = args.decision;
  if (!source) return false;
  const answering = await answeringWorkOf(args.authUser);
  if (!answering) return false;
  if (!isSourceType(source.type)) {
    throw new Error(`No self-answer rule for source type '${source.type}'.`);
  }
  const held = await HOLDS_ANSWERING[source.type]({
    sourceId: source.id,
    answering,
  });
  log(
    'isSelfAnswer: decision=%s source=%s:%s held=%s',
    args.decision.id,
    source.type,
    source.id,
    held
  );
  return held;
};

/** An agent never settles the decision on its own action. */
export const assertNotSelfAnswer = async (args: {
  authUser: AuthUser;
  decision: SourcedDecision;
}): Promise<void> => {
  if (!(await isSelfAnswer(args))) return;
  throw new DomainError(
    'DECISION_SELF_ANSWER',
    `Decision '${args.decision.id}' holds the work answering it, which cannot answer it.`,
    { decision_id: args.decision.id }
  );
};
