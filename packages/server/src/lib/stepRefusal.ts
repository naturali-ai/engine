import { DomainError, type relayedRefusal } from '../errors';

/**
 * A refusal of a step of work that says nothing against the step: admission
 * refused it or its payer cannot pay. The work pauses to take the step again,
 * and an eval run stops. Marked where it is thrown and known by that mark, not
 * by its code: a `builtin` call's refusal carries the same code and fails like
 * any other tool call.
 */
const stepRefusals = new WeakSet<DomainError>();

/** Marks `error`; `admission.ts` marks what its service answered. */
export const markStepRefusal = (error: DomainError): DomainError => {
  stepRefusals.add(error);
  return error;
};

/** The codes a payer refuses spend with; only {@link spendRefusal} builds them. */
export const SPEND_REFUSAL_CODES = [
  'ACTOR_SPEND_UNPAYABLE',
  'SPEND_LIMIT_REACHED',
  'SPEND_UNPAYABLE',
] as const;

export type SpendRefusalCode = (typeof SPEND_REFUSAL_CODES)[number];

export const spendRefusal = (args: {
  code: SpendRefusalCode;
  message: string;
  meta: Record<string, unknown>;
  /** The deployment's own refusal, when it registers one. */
  options?: ReturnType<typeof relayedRefusal>;
}): DomainError => {
  return markStepRefusal(
    new DomainError(args.code, args.message, args.meta, args.options)
  );
};

/** Whether `error` pauses or stops the work whose step raised it. */
export const isStepRefusal = (error: unknown): error is DomainError => {
  return error instanceof DomainError && stepRefusals.has(error);
};

/** The reason a refusal leaves on the work it pauses, within the `pause_reason` column. */
export const refusalPauseReason = (error: DomainError): string => {
  return `${error.wireCode}: ${error.message}`.slice(0, 256);
};
