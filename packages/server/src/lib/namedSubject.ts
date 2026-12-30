import { DomainError } from '../errors';
import { assertActorGroupMember } from './actorGroupContext';
import { type CallSubject, resolveEndUserSubject } from './callSubject';

/**
 * The actor, the group or the member of a group a request names in a project.
 * A name that resolves to no one is refused, never read as no one; an actor
 * learns nothing of a group it is not in, that it exists included.
 */
export const resolveNamedSubject = async (args: {
  projectId: number;
  actorId?: string;
  actorGroupId?: string;
}): Promise<CallSubject> => {
  const { projectId, actorId, actorGroupId } = args;
  const { subject } = await resolveEndUserSubject({
    projectId,
    agent: null,
    endUser: { actorId, actorGroupId: actorGroupId ?? null },
  });
  if (actorId !== undefined && !subject.actor) {
    throw new DomainError('ACTOR_NOT_FOUND', `Actor '${actorId}' not found.`);
  }
  if (actorGroupId === undefined) return subject;
  if (subject.actor) {
    await assertActorGroupMember({
      group: actorGroupId,
      actor: subject.actor.publicId,
    });
  }
  if (!subject.actorGroupPublicId) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `actor_group_id '${actorGroupId}' does not reference an actor group in this project.`
    );
  }
  return subject;
};
