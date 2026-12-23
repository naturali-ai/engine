import createDebug from 'debug';

import { db } from '../db';
import { approvalAnswerOf } from './approvalQuestion';
import { registerDecisionSettledHandler } from './decisionHeldWork';
import { type DecisionRow } from './decisionRecord';
import { loggableError } from './loggableError';
import { isPlainObject } from './plainObject';
import { advancePlaybookCase } from './playbookCascade';
import {
  PLAYBOOK_DECISION_SOURCE,
  playbookDecisionKey,
} from './playbookCaseDecisions';
import {
  appendEntries,
  caseDefinition,
  caseNodeStates,
  playbookCases,
  withLockedCase,
} from './playbookCaseStore';
import { PRINCIPAL_TYPES, type RecordedPrincipal } from './principals';

const log = createDebug('naturali-engine:playbookCases');

/** Who answered, as the entry the answer writes names them. */
const answererOf = (row: DecisionRow): RecordedPrincipal | null => {
  const answeredBy = row.answeredBy;
  if (!isPlainObject(answeredBy)) return null;
  const type = PRINCIPAL_TYPES.find((candidate) => {
    return candidate === answeredBy.type;
  });
  if (!type || typeof answeredBy.id !== 'string') return null;
  const actsFor = answeredBy.acts_for;
  return {
    principalType: type,
    principalId: answeredBy.id,
    actsFor:
      isPlainObject(actsFor) &&
      typeof actsFor.type === 'string' &&
      typeof actsFor.id === 'string'
        ? { type: actsFor.type, id: actsFor.id }
        : null,
  };
};

/**
 * Applies an answered decision of a playbook `decision` node: an approval
 * writes the node's `confirmation` entry, a rejection its `rejection` entry,
 * and the case advances. An answer to inputs that moved since the decision
 * opened writes nothing; the advance opens a decision on the new ones.
 */
const applyAnswer = async (args: {
  row: DecisionRow;
  generationId: string | null;
}): Promise<void> => {
  const { row } = args;
  const answer = approvalAnswerOf(row.answers);
  if (row.status !== 'completed' || !answer || !row.sourceId) return;
  const node = row.sourceNode;
  const caseRow = await db.PlaybookCase.findOne({
    where: { publicId: row.sourceId, projectId: row.projectId },
  });
  if (!caseRow || !node) return;
  const caseFull = await playbookCases.reload(caseRow);
  const definition = await caseDefinition({ row: caseFull });

  await withLockedCase({
    row: caseFull,
    work: async ({ locked, transaction }) => {
      const { views } = await caseNodeStates({
        caseDbId: locked.id as number,
        definition,
        transaction,
      });
      const view = views.get(node);
      const key = view
        ? playbookDecisionKey({
            casePublicId: caseFull.publicId,
            node,
            basis: view.basis,
          })
        : null;
      if (!view || key !== row.dedupKey) {
        log('applyAnswer: decision=%s answers moved inputs', row.publicId);
        return;
      }
      await appendEntries({
        locked,
        transaction,
        generationId: args.generationId,
        entries: [
          {
            node,
            kind: answer.approved ? 'confirmation' : 'rejection',
            field: null,
            value: answer.approved ? view.values : { reason: answer.reason },
            basis: view.basis,
            playbookVersion: caseFull.playbookVersion,
            createdBy: answererOf(row),
            onBehalfOf: null,
          },
        ],
      });
    },
  });
  await advancePlaybookCase({ caseDbId: caseFull.id as number });
};

// The decision is already settled, so a failure is logged, never thrown into the answer.
registerDecisionSettledHandler(async ({ row, answeringGenerationId }) => {
  if (row.sourceType !== PLAYBOOK_DECISION_SOURCE) return;
  log('applyAnswer: decision=%s status=%s', row.publicId, row.status);
  try {
    await applyAnswer({ row, generationId: answeringGenerationId ?? null });
  } catch (error) {
    log(
      'applyAnswer: decision=%s failed %o',
      row.publicId,
      loggableError(error)
    );
  }
});
