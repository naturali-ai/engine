import createDebug from 'debug';
import { db } from 'src/db';

import type { AuthUser } from '../Context';
import { DomainError, notFound } from '../errors';
import { workCaller } from '../middleware/auth';
import { readWorkAuthority } from './actorAuthority';
import { currentCausationChain } from './eventCausation';
import type { GenerationInputMessage } from './generationInputMessages';
import { describeViolations, schemaViolations } from './jsonSchemaValidator';
import { loggableError } from './loggableError';
import { principalOfAuthority } from './principals';
import { assertProjectAcceptsWork } from './projectPause';
import {
  INTERNAL_FAILURE,
  type StoredError,
  toStoredError,
} from './storedError';
import type { PinnedToolContext } from './toolContext';
import { resolveStoredToolContext } from './toolContextCarrier';
import {
  createFiringRecord,
  firingWorkAuthority,
  getTriggerFiring,
  type NewFiring,
  settleFiring,
} from './triggerFirings';
import type { FiringOutcome } from './triggerFiringTargets';
import { waitForFiring } from './triggerFiringWait';
import { dispatchToTarget } from './triggerTargets';
import { readWorkflowTargetConfig } from './triggerWorkflowTarget';
import { isUniqueViolation } from './uniqueViolation';
import {
  captureAuthority,
  requireWorkAuthority,
  type WorkAuthority,
  workAuthorityMissing,
} from './workAuthority';

const log = createDebug('naturali-engine:triggers');

/** The input key a firing's own time is written to. */
export const FIRED_AT_KEY = 'fired_at';

/**
 * Builds the agent message list from the effective input:
 * - `input.messages` (array of `{role, content}`) is used verbatim;
 * - else `input.message` (string) becomes a single user message;
 * - else a non-empty object is JSON-stringified into a user message.
 * Throws `TRIGGER_INPUT_INVALID` when the input yields no message.
 */
export const buildAgentMessages = (
  input: Record<string, unknown>
): GenerationInputMessage[] => {
  if (Array.isArray(input.messages) && input.messages.length > 0) {
    return input.messages as GenerationInputMessage[];
  }
  if (typeof input.message === 'string' && input.message.length > 0) {
    return [{ role: 'user', content: input.message }];
  }
  // The firing time alone is no message.
  if (
    Object.keys(input).some((key) => {
      return key !== FIRED_AT_KEY;
    })
  ) {
    return [{ role: 'user', content: JSON.stringify(input) }];
  }
  throw new DomainError(
    'TRIGGER_INPUT_INVALID',
    'Agent trigger input is empty: it carries no `messages`, `message` or non-empty input object.'
  );
};

/**
 * Validates an orchestration input against its `input_schema` as JSON Schema
 * (`schemaViolations`). Throws `TRIGGER_INPUT_INVALID`; `meta.violations`
 * names each violated path.
 */
export const validateOrchestrationInput = (args: {
  inputSchema: unknown;
  input: Record<string, unknown>;
}): void => {
  const violations = schemaViolations({
    schema: args.inputSchema,
    value: args.input,
  });
  if (violations.length === 0) return;
  throw new DomainError(
    'TRIGGER_INPUT_INVALID',
    `Input does not satisfy input_schema: ${describeViolations(violations)}.`,
    { violations }
  );
};

/** The principal a firing acted as: the trigger, or the caller of a fire. */
export type FiringPrincipal = { principalType: string; principalId: string };

/** A firing's authority; a trigger-scoped credential fires no trigger. */
const firingAuthority = (args: {
  trigger: InstanceType<(typeof db)['Trigger']>;
  projectPublicId: string;
  caller?: AuthUser;
}): Promise<WorkAuthority> => {
  const { caller } = args;
  if (caller && caller.terms.grant.holder !== 'user') {
    throw new DomainError(
      'TRIGGER_RECURSION_FORBIDDEN',
      'A trigger-scoped credential cannot fire a trigger.'
    );
  }
  return firingWorkAuthority({
    triggerPublicId: args.trigger.publicId as string,
    projectId: args.trigger.projectId as number,
    startedBy: caller
      ? captureAuthority({
          authUser: caller,
          projectPublicId: args.projectPublicId,
        })
      : null,
  });
};

/**
 * Names who a firing acts as; its target's entry point checks the start under
 * the firing's authority.
 */
const resolveFiringIdentity = async (args: {
  trigger: InstanceType<(typeof db)['Trigger']>;
  authority: WorkAuthority | null;
}): Promise<{ authority: WorkAuthority; actedAs: FiringPrincipal }> => {
  const { trigger } = args;
  const work = `Firing of trigger '${trigger.publicId as string}'`;
  const authority = requireWorkAuthority({ authority: args.authority, work });
  if (!authority.project) throw workAuthorityMissing({ work });
  await workCaller({ db, authority, work });
  return { authority, actedAs: principalOfAuthority(authority)! };
};

/** Pre-flight input validation per target type (throws 400 before any record). */
const assertFireInputValid = async (args: {
  trigger: InstanceType<(typeof db)['Trigger']>;
  input: Record<string, unknown>;
}): Promise<void> => {
  if (args.trigger.targetType === 'agent') {
    buildAgentMessages(args.input);
    return;
  }
  if (args.trigger.targetType === 'workflow') {
    readWorkflowTargetConfig(args.input);
    return;
  }
  if (args.trigger.targetType === 'orchestration') {
    const orchestration = await db.Orchestration.findOne({
      where: { publicId: args.trigger.targetId as string },
    });
    if (orchestration?.inputSchema) {
      validateOrchestrationInput({
        inputSchema: orchestration.inputSchema,
        input: args.input,
      });
    }
  }
};

type TriggerInstance = InstanceType<(typeof db)['Trigger']>;
type FiringInstance = InstanceType<(typeof db)['TriggerFiring']>;

/** Loads a trigger a firing may run, refusing one that is gone or switched off. */
const loadActiveTrigger = async (args: {
  where: { publicId: string } | { id: number };
  label: string;
}): Promise<TriggerInstance> => {
  const trigger = await db.Trigger.findOne({ where: args.where });
  if (!trigger) {
    throw notFound({ noun: 'Trigger', id: args.label });
  }
  if (!trigger.active) {
    throw new DomainError(
      'TRIGGER_NOT_ACTIVE',
      `Trigger '${args.label}' is inactive.`
    );
  }
  return trigger;
};

/**
 * Targets whose input is a document the run reads, so it carries `fired_at`.
 * A tool's input is its call's arguments, checked against its own schema.
 */
const FIRED_AT_TARGETS = new Set([
  'orchestration',
  'agent',
  'eval',
  'workflow',
]);

/**
 * The effective input for a firing: the trigger's stored input, overlaid by
 * whatever the fire supplied, then the firing's own `fired_at`. Exported
 * because the event path settles it before the firing row is written, so the
 * row records what was dispatched and a redelivery reads the same time.
 */
export const mergeFiringInput = (args: {
  trigger: TriggerInstance;
  fireInput?: Record<string, unknown> | null;
  firedAt: Date;
}): Record<string, unknown> => {
  const merged = {
    ...((args.trigger.input as Record<string, unknown> | null) ?? {}),
    ...(args.fireInput ?? {}),
  };
  if (!FIRED_AT_TARGETS.has(args.trigger.targetType as string)) return merged;
  return { ...merged, [FIRED_AT_KEY]: args.firedAt.toISOString() };
};

export { assertFireInputValid };

/**
 * The credentials and context a dispatch needs, resolved at fire time.
 *
 * The authority is the one the firing row stores; the `tool_context` is
 * resolved again, since a secret may have been rotated since the first
 * attempt.
 */
const resolveDispatchCredentials = async (args: {
  trigger: TriggerInstance;
  stored: unknown;
  fireToolContext?: PinnedToolContext | null;
}): Promise<{
  authority: WorkAuthority;
  actedAs: FiringPrincipal;
  effectiveToolContext?: PinnedToolContext;
}> => {
  const { authority, actedAs } = await resolveFiringIdentity({
    trigger: args.trigger,
    authority: await readWorkAuthority(args.stored),
  });

  const effectiveToolContext = await resolveStoredToolContext({
    stored: args.trigger.toolContext,
    supplied: args.fireToolContext,
    projectId: args.trigger.projectId as number,
  });

  return { authority, actedAs, effectiveToolContext };
};

type FireArgs = {
  triggerPublicId: string;
  source: string;
  fireInput?: Record<string, unknown> | null;
  fireToolContext?: Record<string, string> | null;
  /** See `TriggerFiring.idempotencyKey`. */
  idempotencyKey?: string | null;
  /** Set for a manual fire; absent when nobody called the trigger. */
  caller?: AuthUser;
};

/**
 * The synchronous pre-flight of a firing, before any row exists: a throw is
 * the caller's HTTP error, or the refusal a schedule records. Answers what the
 * firing is stored with.
 */
export const prepareFiring = async (args: FireArgs): Promise<NewFiring> => {
  log('prepareFiring: trigger=%s source=%s', args.triggerPublicId, args.source);

  const trigger = await loadActiveTrigger({
    where: { publicId: args.triggerPublicId },
    label: args.triggerPublicId,
  });
  const projectId = trigger.projectId as number;
  await assertProjectAcceptsWork({ projectId });

  const project = await db.Project.findOne({ where: { id: projectId } });
  const { authority } = await resolveFiringIdentity({
    trigger,
    authority: await firingAuthority({
      trigger,
      projectPublicId: project?.publicId as string,
      caller: args.caller,
    }),
  });

  const input = mergeFiringInput({
    trigger,
    fireInput: args.fireInput,
    firedAt: new Date(),
  });
  await assertFireInputValid({ trigger, input });
  // Only for its refusal: the worker resolves it again, at the start.
  await resolveStoredToolContext({ stored: trigger.toolContext, projectId });

  return {
    triggerId: trigger.id as number,
    projectId,
    source: args.source,
    input,
    idempotencyKey: args.idempotencyKey,
    causationChain: currentCausationChain(),
    authority,
    toolContext: args.fireToolContext,
  };
};

/** Checks a firing and leaves it to the queue, answering its stored row. */
export const acceptFiring = async (args: FireArgs): Promise<FiringInstance> => {
  return createFiringRecord(await prepareFiring(args));
};

/** Fires a trigger and waits for the outcome, whichever process runs it. */
export const fireTriggerNow = async (args: FireArgs) => {
  const firing = await acceptFiring(args);
  await waitForFiring({ firingId: firing.publicId });
  return getTriggerFiring({ id: firing.publicId });
};

type RunFiringArgs = {
  firing: FiringInstance;
  /** The caller's own, over the trigger's. */
  toolContext?: PinnedToolContext;
  /** Marks the start that must not happen twice; throws where it may not be made. */
  markStarted: () => Promise<void>;
};

const failureOf = (error: unknown): StoredError => {
  return toStoredError({
    error,
    opaque: INTERNAL_FAILURE,
    label: 'trigger firing',
  });
};

/** What a start needs, all resolved now: neither survives a restart. */
const resolveStart = async (args: RunFiringArgs) => {
  const { firing } = args;
  const trigger = await loadActiveTrigger({
    where: { id: firing.triggerId },
    label: String(firing.triggerId),
  });
  await assertProjectAcceptsWork({ projectId: firing.projectId });
  return {
    trigger,
    ...(await resolveDispatchCredentials({
      trigger,
      stored: firing.authority,
      fireToolContext: args.toolContext,
    })),
  };
};

/**
 * The outcome of dispatching to the target; a target that refused the work or
 * failed is one. Throws only where the start itself is in doubt: its mark could
 * not be made, or another worker started the same target.
 */
const dispatchFiring = async (
  args: RunFiringArgs & { start: Awaited<ReturnType<typeof resolveStart>> }
): Promise<FiringOutcome> => {
  const { firing, start } = args;
  const { trigger } = start;
  const mark: { made: boolean; failure?: unknown } = { made: false };
  try {
    const result = await dispatchToTarget({
      targetType: trigger.targetType as string,
      targetId: trigger.targetId as string,
      action: (trigger.action as string | null) ?? null,
      projectId: firing.projectId,
      input: (firing.input as Record<string, unknown> | null) ?? {},
      toolContext: start.effectiveToolContext,
      authority: start.authority,
      triggerId: trigger.publicId as string,
      firingId: firing.publicId,
      markStarted: async () => {
        await args.markStarted().catch((error: unknown) => {
          mark.failure = error;
          throw error;
        });
        mark.made = true;
      },
    });
    return { result };
  } catch (error) {
    if (mark.failure) throw mark.failure;
    if (!mark.made && isUniqueViolation(error)) throw error;
    log('dispatchFiring: id=%s %o', firing.publicId, loggableError(error));
    return { error: failureOf(error) };
  }
};

/**
 * Starts a stored firing's target and settles the firing with what it came to.
 * A refusal is recorded on the row, the only place an absent caller reads it;
 * any other failure before the start throws, for the queue to try again.
 */
export const runFiring = async (args: RunFiringArgs): Promise<void> => {
  const { firing } = args;
  log('runFiring: id=%s', firing.publicId);
  let start: Awaited<ReturnType<typeof resolveStart>>;
  try {
    start = await resolveStart(args);
  } catch (error) {
    if (!(error instanceof DomainError)) throw error;
    await settleFiring({ firing, outcome: { error: failureOf(error) } });
    return;
  }
  await firing.update({
    status: 'running',
    startedAt: new Date(),
    actedAsPrincipalType: start.actedAs.principalType,
    actedAsPrincipalId: start.actedAs.principalId,
  });
  const outcome = await dispatchFiring({ ...args, start });
  await settleFiring({ firing, outcome });
};
