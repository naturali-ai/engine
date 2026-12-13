import createDebug from 'debug';

import { db } from '../db';

const log = createDebug('naturali-engine:decisions');

/** The work a decision holds, resumed on its answer or expiry. */
export type DecisionOrigin =
  | { type: 'orchestration_run'; id: string; node: string }
  | {
      type: 'generation';
      id: string;
      agentId: string | null;
      sessionId: string | null;
    };

/** The `source_*` columns of a decision `origin` holds. */
export const sourceColumnsOf = (origin: DecisionOrigin | undefined) => {
  if (!origin) return { sourceType: null, sourceId: null, sourceNode: null };
  if (origin.type === 'orchestration_run') {
    return {
      sourceType: origin.type,
      sourceId: origin.id,
      sourceNode: origin.node,
    };
  }
  return {
    sourceType: origin.type,
    sourceId: origin.id,
    sourceNode: null,
    sourceAgentId: origin.agentId,
    sourceSessionId: origin.sessionId,
  };
};

/**
 * What a decision a person answers resumes: the work its caller names, else
 * the generation whose turn asked it (`askedBy`), continued on the answer by
 * `agentQuestionContinuation.ts`.
 */
export const personDecisionOrigin = async (args: {
  origin?: DecisionOrigin;
  askedBy?: string | null;
}): Promise<DecisionOrigin | undefined> => {
  if (args.origin || !args.askedBy) return args.origin;
  const generation = await db.Generation.findOne({
    where: { publicId: args.askedBy },
    attributes: ['publicId', 'agentPublicId', 'sessionId'],
  });
  if (!generation) return undefined;
  const session = generation.sessionId
    ? await db.Session.findByPk(generation.sessionId, {
        attributes: ['publicId'],
      })
    : null;
  log('personDecisionOrigin: generation=%s', generation.publicId);
  return {
    type: 'generation',
    id: generation.publicId,
    agentId: generation.agentPublicId,
    sessionId: session?.publicId ?? null,
  };
};
