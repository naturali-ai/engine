import { authenticatedTestClient } from '../testClient';

/**
 * A `decision` node a person answers with any object: the node a test parks a
 * run on when what it checks is the park and the resume, not the question.
 */
export const parkNode = (args: { id: string; instructions?: string }) => {
  return {
    id: args.id,
    type: 'decision',
    questions: [
      {
        type: 'value',
        name: 'input',
        instructions: args.instructions ?? 'Answer to continue.',
        schema: { type: 'object' },
      },
    ],
    answerer: { type: 'person' },
  };
};

/** Answers a {@link parkNode}'s decision, which resumes the parked run. */
export const answerPark = (args: {
  token: string;
  decisionId: string;
  value?: Record<string, unknown>;
}) => {
  return authenticatedTestClient(args.token)
    .post(`/api/v1/decisions/${args.decisionId}/answer`)
    .send({ answers: [{ name: 'input', value: args.value ?? {} }] });
};
