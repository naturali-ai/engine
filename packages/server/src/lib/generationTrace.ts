import createDebug from 'debug';

import { db } from '../db';
import { notFound } from '../errors';
import { type Transaction } from './dbTransaction';

const log = createDebug('naturali-engine:generationTrace');

type TraceRow = InstanceType<typeof db.Trace>;

/**
 * Trace ids are unique across projects, so another project's trace is the one
 * id a turn can neither join nor create: it refuses as not found.
 */
const foreignTraceRefusals = new WeakSet<Error>();

/** The refusal {@link findJoinableTrace} throws. */
export const isForeignTraceRefusal = (error: unknown): boolean => {
  return error instanceof Error && foreignTraceRefusals.has(error);
};

/**
 * The trace `traceId` names in `projectId`, or null when it names none; one of
 * another project refuses. The one lookup of a trace a write joins.
 */
export const findJoinableTrace = async (args: {
  traceId: string;
  projectId: number;
  transaction?: Transaction;
}): Promise<TraceRow | null> => {
  const trace = await db.Trace.findOne({
    where: { publicId: args.traceId },
    transaction: args.transaction,
  });
  if (trace && trace.projectId !== args.projectId) {
    log("findJoinableTrace: %s is another project's", args.traceId);
    const refusal = notFound({ noun: 'Trace', id: args.traceId });
    foreignTraceRefusals.add(refusal);
    throw refusal;
  }
  return trace;
};

/**
 * The internal id of a trace a lineage write names; another project's is
 * answered as an id naming no trace.
 */
export const findTraceDbId = async (args: {
  traceId: string | null | undefined;
  projectId: number;
  transaction?: Transaction;
}): Promise<number | null> => {
  if (!args.traceId) return null;
  const trace = await db.Trace.findOne({
    where: { publicId: args.traceId, projectId: args.projectId },
    attributes: ['id'],
    transaction: args.transaction,
  });
  return (trace?.id as number | undefined) ?? null;
};

// Scoped to the caller's transaction so a subsequent Generation.create failure
// rolls the (newly-created) Trace back too — see createGenerationRecord.
export const findOrCreateTrace = async (args: {
  traceId: string;
  projectId: number;
  agentDbId: number;
  // Written at creation, not left for the completion write: an in-flight or
  // failed turn belongs to its chain too, and the chain budget counts rows.
  parentTraceDbId?: number | null;
  rootTraceDbId?: number | null;
  transaction: Transaction;
}): Promise<TraceRow> => {
  const existingTrace = await findJoinableTrace(args);
  if (existingTrace) return existingTrace;

  return db.Trace.create(
    {
      publicId: args.traceId,
      projectId: args.projectId,
      agentId: args.agentDbId,
      fileId: null,
      stepCount: 0,
      parentTraceId: args.parentTraceDbId ?? null,
      rootTraceId: args.rootTraceDbId ?? null,
    },
    { transaction: args.transaction }
  );
};
