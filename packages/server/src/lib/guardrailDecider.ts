import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import {
  type DeciderQuestions,
  isApprovalQuestionSet,
  parseDeciderQuestions,
} from './deciderQuestions';

const log = createDebug('naturali-engine:guardrails');

/**
 * A guardrail's `decider_id` names a decider in its project that asks one
 * `approval` question and nothing else: the decision a `require_decision`
 * outcome opens approves or refuses the held call.
 */

const notApproval = (args: {
  field: string;
  deciderId: string;
  guardrailIds?: string[];
}): DomainError => {
  return new DomainError(
    'VALIDATION_FAILED',
    `Decider '${args.deciderId}' must ask one approval question and no other to decide a guardrail's held call.`,
    {
      field: args.field,
      decider_id: args.deciderId,
      ...(args.guardrailIds && { guardrail_ids: args.guardrailIds }),
    }
  );
};

/** Refuses a `decider_id` that names no approval decider in the project. */
export const assertGuardrailDecider = async (args: {
  deciderId: string | null | undefined;
  projectId: number;
}): Promise<void> => {
  if (!args.deciderId) return;
  log('assertGuardrailDecider: deciderId=%s', args.deciderId);
  const decider = await db.Decider.findOne({
    where: { publicId: args.deciderId, projectId: args.projectId },
    attributes: ['questions'],
  });
  if (!decider) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `Guardrail decider_id '${args.deciderId}' names no decider in the project.`,
      { field: 'decider_id', decider_id: args.deciderId }
    );
  }
  const questions = parseDeciderQuestions(decider.questions, {
    approval: 'accepted',
  });
  if (!isApprovalQuestionSet(questions)) {
    throw notApproval({ field: 'decider_id', deciderId: args.deciderId });
  }
};

/** The guardrails naming a decider, by public id. */
export const guardrailsNamingDecider = async (args: {
  projectId: number;
  deciderId: string;
}): Promise<string[]> => {
  const rows = await db.Guardrail.findAll({
    where: { projectId: args.projectId, deciderId: args.deciderId },
    attributes: ['publicId'],
    order: [['publicId', 'ASC']],
  });
  return rows.map((row) => {
    return row.publicId;
  });
};

/** Refuses a question set a guardrail naming the decider could not use. */
export const assertDeciderKeepsGuardrails = async (args: {
  projectId: number;
  deciderId: string;
  questions: DeciderQuestions;
}): Promise<void> => {
  if (isApprovalQuestionSet(args.questions)) return;
  const guardrailIds = await guardrailsNamingDecider(args);
  if (guardrailIds.length === 0) return;
  throw notApproval({
    field: 'questions',
    deciderId: args.deciderId,
    guardrailIds,
  });
};
