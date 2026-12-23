/**
 * How a firing recognises the target it started: the record a target writes
 * takes an id made from the firing's own, so a worker that takes the firing
 * over finds it instead of starting another.
 */
import { PUBLIC_ID_PREFIXES } from '@naturali/engine-postgresdb';

import { db } from '../db';
import { getGenerationTranscript } from './generationTranscript';
import { mapRunWithIncludes } from './orchestrationRunHelpers';
import { INTERNAL_FAILURE, type StoredError } from './storedError';
import { RUN_SETTLED_STATUSES } from './tasksQueue';

/** What a firing's target came to, as the firing records it. */
export type FiringOutcome =
  { result: Record<string, unknown> } | { error: StoredError };

/** A target an earlier start left; `outcome` is null while it still runs. */
export type FoundTarget = { outcome: FiringOutcome | null };

const OUTPUT_MAX_CHARS = 4000;

/** Serializes a target's output and truncates it so firing records stay small. */
const truncateOutput = (value: unknown): unknown => {
  if (value === undefined || value === null) return null;
  let serialized: string;
  try {
    serialized = typeof value === 'string' ? value : JSON.stringify(value);
  } catch {
    serialized = String(value);
  }
  if (serialized.length <= OUTPUT_MAX_CHARS) return value;
  return { truncated: true, preview: serialized.slice(0, OUTPUT_MAX_CHARS) };
};

export const targetResult = (args: {
  targetType: string;
  id: string | null;
  status: string;
  output: unknown;
}): Record<string, unknown> => {
  return {
    target_type: args.targetType,
    result_id: args.id,
    status: args.status,
    output: truncateOutput(args.output),
  };
};

type RecordedTarget = {
  prefix: string;
  find: (id: string) => Promise<FoundTarget | null>;
};

const findRun = async (id: string): Promise<FoundTarget | null> => {
  const row = await db.OrchestrationRun.findOne({
    where: { publicId: id },
    attributes: ['id'],
  });
  if (!row) return null;
  const run = await mapRunWithIncludes(row.id as number);
  const rests =
    RUN_SETTLED_STATUSES.has(run.status) || run.status === 'awaiting_input';
  return {
    outcome: rests
      ? {
          result: targetResult({
            targetType: 'orchestration',
            id,
            status: run.status,
            output: run.output,
          }),
        }
      : null,
  };
};

const findGeneration = async (id: string): Promise<FoundTarget | null> => {
  const row = await db.Generation.findOne({
    where: { publicId: id },
    attributes: ['status', 'error'],
  });
  if (!row) return null;
  if (row.status === 'running') return { outcome: null };
  if (row.status === 'failed') {
    const { code, message, meta } = row.error ?? {};
    return {
      outcome: {
        error: {
          code: String(code ?? INTERNAL_FAILURE.code),
          message: String(message ?? INTERNAL_FAILURE.message),
          meta: { ...(meta as object | undefined), generation_id: id },
        },
      },
    };
  }
  const { output } = await getGenerationTranscript({ generationId: id });
  return {
    outcome: {
      result: targetResult({
        targetType: 'agent',
        id,
        status: row.status,
        output: output?.content,
      }),
    },
  };
};

/** An eval run goes on by itself, so finding it is the whole outcome. */
const findEvalRun = async (id: string): Promise<FoundTarget | null> => {
  const row = await db.EvalRun.findOne({
    where: { publicId: id },
    attributes: ['status'],
  });
  return (
    row && {
      outcome: {
        result: targetResult({
          targetType: 'eval',
          id,
          status: row.status,
          output: null,
        }),
      },
    }
  );
};

/** A tool call and a workflow's moves leave no record a firing can name. */
const RECORDED_TARGETS: Record<string, RecordedTarget | undefined> = {
  orchestration: { prefix: PUBLIC_ID_PREFIXES.orchestrationRun, find: findRun },
  agent: { prefix: PUBLIC_ID_PREFIXES.generation, find: findGeneration },
  eval: { prefix: PUBLIC_ID_PREFIXES.evalRun, find: findEvalRun },
};

/** The id the firing's target record takes. */
export const targetRecordId = (args: {
  firingId: string;
  targetType: string;
}): string | undefined => {
  const recorded = RECORDED_TARGETS[args.targetType];
  if (!recorded) return undefined;
  const suffix = args.firingId.slice(PUBLIC_ID_PREFIXES.triggerFiring.length);
  return `${recorded.prefix}${suffix}`;
};

/** The target an earlier start of the firing recorded, or null for none. */
export const findStartedTarget = async (args: {
  firingId: string;
  targetType: string;
}): Promise<FoundTarget | null> => {
  const id = targetRecordId(args);
  if (id === undefined) return null;
  return (await RECORDED_TARGETS[args.targetType]?.find(id)) ?? null;
};
