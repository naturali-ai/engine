import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import { checkAnswerEdits } from './approvalEdit';
import {
  type ApprovalAnswer,
  type ApprovalQuestion,
  approvalQuestionOf,
  readApprovalAnswer,
} from './approvalQuestion';
import {
  type ChoiceQuestion,
  type DeciderQuestion,
  type DecisionAnswer,
  parseDeciderQuestions,
  type PredicateQuestion,
  type ScoreQuestion,
  type ValueQuestion,
} from './deciderQuestions';
import type { AnsweredBy } from './decisionBackends';
import {
  announceDecision,
  type DecisionRow,
  decisions,
  mapDecision,
  type MappedDecision,
} from './decisionRecord';
import { answerPending, expirePending } from './decisionWrites';
import { describeViolations, schemaViolations } from './jsonSchemaValidator';
import { isPlainObject } from './plainObject';
import type { RequestPrincipal } from './principals';
import { sealToolContext } from './queuedSecrets';
import { sanitizeCallerToolContext } from './toolContext';

const log = createDebug('naturali-engine:decisions');

/**
 * A person's answer to a `pending` decision: one entry per question, each
 * inside its answer space, stored in the shape a machine's answers have.
 */

const invalid = (path: string, message: string): DomainError => {
  return new DomainError('VALIDATION_FAILED', `${path} ${message}`, { path });
};

const FIELD_OF: Record<Exclude<DeciderQuestion['type'], 'approval'>, string> = {
  predicate: 'probability',
  choice: 'choice',
  score: 'score',
  value: 'value',
};

type Reader<Q extends DeciderQuestion> = (args: {
  at: string;
  question: Q;
  value: unknown;
}) => DecisionAnswer;

const readPredicate: Reader<PredicateQuestion> = ({ at, question, value }) => {
  if (value !== 0 && value !== 1) throw invalid(at, 'must be 0 or 1.');
  return { type: 'predicate', name: question.name, probability: value };
};

const readChoice: Reader<ChoiceQuestion> = ({ at, question, value }) => {
  const declared = question.choices.some((choice) => {
    return choice.value === value;
  });
  if (typeof value !== 'string' || !declared) {
    throw invalid(at, "must be one of the question's choice values.");
  }
  return { type: 'choice', name: question.name, choice: value };
};

const readScore: Reader<ScoreQuestion> = ({ at, question, value }) => {
  const top = question.levels.length - 1;
  const inRange =
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= top;
  if (!inRange) throw invalid(at, `must be a level index in 0–${top}.`);
  return { type: 'score', name: question.name, score: value };
};

const readValue: Reader<ValueQuestion> = ({ at, question, value }) => {
  if (value === undefined) throw invalid(at, 'is required.');
  const violations = schemaViolations({ schema: question.schema, value });
  if (violations.length > 0) {
    throw invalid(
      at,
      `does not satisfy the question's schema: ${describeViolations(violations)}.`
    );
  }
  return { type: 'value', name: question.name, value };
};

/** A question a stored decision holds: a decider's, or the engine's approval. */
type StoredQuestion = DeciderQuestion | ApprovalQuestion;

const readAnswer = (args: {
  path: string;
  question: StoredQuestion;
  answer: Record<string, unknown>;
}): DecisionAnswer | ApprovalAnswer => {
  const { path, question, answer } = args;
  if (question.type === 'approval') {
    return readApprovalAnswer({ path, question, answer });
  }
  const field = FIELD_OF[question.type];
  for (const key of Object.keys(answer)) {
    if (key !== 'name' && key !== field) {
      throw invalid(
        `${path}.${key}`,
        `is not part of a '${question.type}' answer, which takes '${field}'.`
      );
    }
  }
  const read = { at: `${path}.${field}`, value: answer[field] };
  switch (question.type) {
    case 'predicate':
      return readPredicate({ ...read, question });
    case 'choice':
      return readChoice({ ...read, question });
    case 'score':
      return readScore({ ...read, question });
    case 'value':
      return readValue({ ...read, question });
  }
};

/** Reads the answers in question order, or throws naming the path at fault. */
export const parsePersonAnswers = (args: {
  questions: StoredQuestion[];
  answers: unknown;
}): Array<DecisionAnswer | ApprovalAnswer> => {
  if (!Array.isArray(args.answers)) {
    throw invalid('answers', 'must be an array.');
  }
  const byName = new Map<
    string,
    { path: string; answer: Record<string, unknown> }
  >();
  for (const [index, answer] of args.answers.entries()) {
    const path = `answers[${index}]`;
    if (!isPlainObject(answer)) throw invalid(path, 'must be an object.');
    const { name } = answer;
    if (
      typeof name !== 'string' ||
      !args.questions.some((question) => {
        return question.name === name;
      })
    ) {
      throw invalid(`${path}.name`, 'names no question.');
    }
    if (byName.has(name)) throw invalid(path, `answers '${name}' twice.`);
    byName.set(name, { path, answer });
  }
  return args.questions.map((question) => {
    const entry = byName.get(question.name);
    if (!entry) {
      throw invalid('answers', `has no answer to '${question.name}'.`);
    }
    return readAnswer({ ...entry, question });
  });
};

const notPending = (row: DecisionRow): DomainError => {
  if (row.status === 'expired') {
    return new DomainError(
      'DECISION_EXPIRED',
      `Decision '${row.publicId}' expired unanswered.`,
      { decision_id: row.publicId }
    );
  }
  return new DomainError(
    'DECISION_NOT_PENDING',
    `Decision '${row.publicId}' is ${row.status}, not pending.`,
    { decision_id: row.publicId, status: row.status }
  );
};

/** The question set the decision was opened under. */
const questionsOf = async (row: DecisionRow): Promise<StoredQuestion[]> => {
  const approval = approvalQuestionOf(row.questions);
  if (approval) return [approval];
  if (row.questions)
    return parseDeciderQuestions(row.questions, { approval: 'accepted' });
  const decider = await db.Decider.findOne({
    where: { publicId: row.deciderId, projectId: row.projectId },
    attributes: ['id'],
  });
  const archived = decider
    ? await db.DeciderVersion.findOne({
        where: { deciderId: decider.id, version: row.deciderVersion },
      })
    : null;
  /* istanbul ignore next -- deleting a decider expires its pending decisions. */
  if (!archived) throw notPending(row);
  return parseDeciderQuestions(
    (archived.config as { questions: unknown }).questions,
    { approval: 'accepted' }
  );
};

/** Settles the decision as expired when its deadline passed unanswered. */
const expiredError = async (row: DecisionRow): Promise<DomainError> => {
  if (await expirePending({ where: { id: row.id }, now: new Date() })) {
    await announceDecision({ decisionDbId: row.id as number });
  }
  return notPending(await decisions.reload(row));
};

/** The decision, when it still takes an answer; else throws why not. */
export const getAnswerable = async (args: {
  projectIds?: number[];
  id: string;
  now: Date;
}): Promise<DecisionRow> => {
  const { id, now, projectIds } = args;
  const row = await decisions.getByPublicId({ projectIds, id });
  if (row.status !== 'pending') throw notPending(row);
  if (row.expiresAt && row.expiresAt <= now) throw await expiredError(row);
  return row;
};

export const answerDecision = async (args: {
  projectIds?: number[];
  id: string;
  answers: unknown;
  principal: RequestPrincipal;
  /** The generation whose tool call answers; null outside one. */
  generationId: string | null;
  /**
   * The bag the action an approval runs carries, held only for that run. The
   * action runs outside any generation, so a forged `session_id` is stripped.
   */
  toolContext?: Record<string, string>;
}): Promise<MappedDecision> => {
  log('answerDecision: id=%s', args.id);
  const now = new Date();
  const row = await getAnswerable({ ...args, now });

  const toolContext = sanitizeCallerToolContext(args.toolContext);
  const answers = await checkAnswerEdits({
    answers: parsePersonAnswers({
      questions: await questionsOf(row),
      answers: args.answers,
    }),
    proposedAction: row.proposedAction ?? null,
    projectId: row.projectId,
  });
  const answeredBy: AnsweredBy = {
    type: args.principal.principalType,
    id: args.principal.principalId,
    acts_for: args.principal.actsFor,
  };
  const written = await answerPending({
    decisionDbId: row.id as number,
    answers,
    answeredBy,
    toolContext: sealToolContext(toolContext),
    now,
  });
  if (!written) {
    const current = await decisions.reload(row);
    throw current.status === 'pending'
      ? await expiredError(current)
      : notPending(current);
  }
  await announceDecision({
    decisionDbId: row.id as number,
    toolContext,
    answeringGenerationId: args.generationId,
  });
  return mapDecision(await decisions.reload(row));
};
