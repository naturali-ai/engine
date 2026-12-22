import createDebug from 'debug';

import type { PlaybookDefinition } from './playbookDefinition';
import { policiesSearchKnowledge } from './policiesAllow';
import type { ValidationProblem } from './validationProblems';

const log = createDebug('naturali-engine:playbookKnowledgeGrant');

/** The action a version's grant must allow for its knowledge to be read. */
const KNOWLEDGE_ACTION = 'knowledge:SearchKnowledge';

/** Each place the definition declares `knowledge`, and who declares it. */
const knowledgeSites = (
  definition: PlaybookDefinition
): { path: string; declarer: string }[] => {
  return [
    ...(definition.knowledge === undefined
      ? []
      : [{ path: 'definition.knowledge', declarer: 'The playbook' }]),
    ...definition.nodes.flatMap((node, index) => {
      return node.knowledge === undefined
        ? []
        : [
            {
              path: `definition.nodes[${index}].knowledge`,
              declarer: `Node '${node.id}'`,
            },
          ];
    }),
  ];
};

/**
 * Knowledge the version's grant cannot read is never read: not by a case
 * turn, a case search or a node's generation. `undefined` states no grant, and
 * checks none.
 */
export const knowledgeGrantProblems = async (args: {
  definition: PlaybookDefinition;
  policyIds: string[] | null | undefined;
  projectPublicId: string;
}): Promise<ValidationProblem[]> => {
  const { policyIds } = args;
  if (policyIds === undefined) return [];
  const sites = knowledgeSites(args.definition);
  if (sites.length === 0) return [];
  const granted = await policiesSearchKnowledge({
    carrier: 'playbookVersions',
    policyIds,
    projectPublicId: args.projectPublicId,
  });
  log('knowledgeGrantProblems: sites=%d granted=%s', sites.length, granted);
  if (granted) return [];
  return sites.map(({ path, declarer }) => {
    return {
      code: 'KNOWLEDGE_NOT_GRANTED',
      path,
      message: `${declarer} declares knowledge, but the playbook's policy_ids do not allow ${KNOWLEDGE_ACTION}, so it is never read.`,
    };
  });
};

/**
 * What a case turn tells the model, and records in its transcript, for each
 * case whose playbook version's grant denies reading its knowledge.
 */
export const deniedKnowledgeNote = (
  denied: {
    caseId: string;
    playbook: { name: string; publicId: string };
    version: number;
  }[]
): string | null => {
  if (denied.length === 0) return null;
  const lines = denied.map(({ caseId, playbook, version }) => {
    return `- Case ${caseId}: playbook ${playbook.name} (playbook_id ${playbook.publicId}, version ${version}) declares knowledge, but its policy_ids do not allow ${KNOWLEDGE_ACTION}.`;
  });
  return [
    'This knowledge was not read for this turn:',
    ...lines,
    'If answering needs it, say that the playbook may not read its knowledge. Do not guess what it holds.',
  ].join('\n');
};
