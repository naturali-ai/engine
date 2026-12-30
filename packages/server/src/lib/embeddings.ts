import createDebug from 'debug';

import type { AuthUser } from '../Context';
import { db } from '../db';
import { DomainError } from '../errors';
import { requestSubject } from './callSubject';
import {
  type EmbeddingModelChoice,
  getEmbeddings,
  projectEmbeddingBilling,
} from './embedding';
import { askEmbeddingWrite } from './embeddingAdmission';
import type { RequestPrincipal } from './principals';
import { assertProjectSpendWithinQuota } from './quotaGates';

const log = createDebug('naturali-engine:embeddings');

/**
 * The project a stateless embedding call is billed to. `null` when the request
 * names none and the credential is bound to none — a plain JWT call belongs to
 * no project, so there is nothing to attribute the usage event to.
 */
const resolveBillingProjectId = async (args: {
  projectPublicId: string | null;
}): Promise<number | null> => {
  if (!args.projectPublicId) return null;
  const project = await db.Project.findOne({
    where: { publicId: args.projectPublicId },
  });
  return (project?.id as number | undefined) ?? null;
};

/**
 * Embeddings a caller asks for, billed to `projectId`, or the actor the
 * caller's request serves there, and refused by its `enforce` token/cost
 * quotas before the provider is called.
 */
export const embedForProject = async (args: {
  projectId: number;
  /** The request asking, `undefined` for work no request makes. */
  caller: AuthUser | undefined;
  texts: string[];
  pinned?: EmbeddingModelChoice;
  /** Who the embedding acts as; admission is asked unless its request asked. */
  embedAs: RequestPrincipal | null;
}): Promise<number[][]> => {
  const subject = await requestSubject(args);
  await assertProjectSpendWithinQuota({ subject, spend: 'embedding' });
  await askEmbeddingWrite({
    projectId: subject.projectId,
    principal: args.embedAs,
    work: 'The embedding call',
  });
  return getEmbeddings({
    texts: args.texts,
    billing: { subject, generationId: null, sessionId: null },
    subject: null,
    pinned: args.pinned,
  });
};

export const createEmbeddings = async (args: {
  inputs: string[];
  projectPublicId: string | null;
  embedAs: RequestPrincipal | null;
  caller: AuthUser | undefined;
}): Promise<number[][]> => {
  log(
    'createEmbeddings: count=%d projectId=%s',
    args.inputs.length,
    args.projectPublicId
  );

  if (!process.env.EMBEDDING_PROVIDER || !process.env.EMBEDDING_MODEL) {
    throw new DomainError(
      'EMBEDDING_NOT_CONFIGURED',
      'Embedding service is not configured on this server.'
    );
  }

  const projectId = await resolveBillingProjectId({
    projectPublicId: args.projectPublicId,
  });
  const embeddings =
    projectId === null
      ? await getEmbeddings({
          texts: args.inputs,
          billing: projectEmbeddingBilling({ projectId: null }),
          subject: null,
        })
      : await embedForProject({
          projectId,
          caller: args.caller,
          texts: args.inputs,
          embedAs: args.embedAs,
        });

  log('createEmbeddings: done count=%d', embeddings.length);
  return embeddings;
};
