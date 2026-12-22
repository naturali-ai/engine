import createDebug from 'debug';

import { db } from '../db';
import { DomainError, notFound } from '../errors';
import { isRegisteredIamAction } from './iamRegistrations';
import { parseSrn } from './srn';
import { assertWriterHolds, type Writer } from './writerRule';

const log = createDebug('naturali-engine:policyAttachments');

/** What `PolicyAttachment.resource` holds. */
const MAX_RESOURCE_LENGTH = 1024;

const invalid = (message: string): DomainError => {
  return new DomainError('VALIDATION_FAILED', message);
};

/** The project of the one resource a name is of. */
const projectOfResource = (resource: string) => {
  if (resource.length > MAX_RESOURCE_LENGTH) {
    throw invalid(`resource is over ${MAX_RESOURCE_LENGTH} characters`);
  }
  const parsed = parseSrn(resource);
  const steps =
    parsed.ok && parsed.value.kind === 'name' ? parsed.value.steps : [];
  const [root] = steps;
  const leaf = steps[steps.length - 1];
  if (steps.length < 2 || !root.id || !leaf.id) {
    throw invalid(`resource '${resource}' must name one resource by its id`);
  }
  return root.id;
};

/** A built-in resource carries its policies on its own row, never here. */
export const assertAttachableAction = (action: unknown): void => {
  if (typeof action === 'string' && isRegisteredIamAction(action)) return;
  throw invalid('action must be one this deployment registered');
};

/**
 * Records the policies a front end's resource acts under, as the write leaves
 * them; an empty list removes the record. While recorded, `POLICY_CARRIERS`
 * holds an edit or a delete of each policy to the rules of any carrier.
 */
export const attachPolicies = async (args: {
  resource: string;
  policyIds: unknown;
  writer: Writer;
}): Promise<{ resource: string; policy_ids: string[] }> => {
  const projectPublicId = projectOfResource(args.resource);
  if (!Array.isArray(args.policyIds)) {
    throw invalid('policy_ids must be a list of policy ids');
  }
  const project = await db.Project.findOne({
    where: { publicId: projectPublicId },
    attributes: ['id'],
  });
  if (!project) throw notFound({ noun: 'Project', id: projectPublicId });

  const projectId = project.id as number;
  const policies = await assertWriterHolds({
    carrier: 'policyAttachments',
    writer: args.writer,
    projectId,
    carried: { policyIds: args.policyIds },
  });
  const policyIds = policies.map(({ publicId }) => {
    return publicId;
  });
  if (policyIds.length === 0) {
    await db.PolicyAttachment.destroy({ where: { resource: args.resource } });
  } else {
    await db.PolicyAttachment.upsert(
      { projectId, resource: args.resource, policyIds },
      { conflictFields: ['resource'] }
    );
  }
  log('attachPolicies: resource=%s policies=%o', args.resource, policyIds);
  return { resource: args.resource, policy_ids: policyIds };
};
