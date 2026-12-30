import type { AuthUser } from '../Context';
import { actorHeaderInvalid, requestActorId } from '../lib/actorIdHeader';
import { currentActorId, findActor } from '../lib/actorResolution';
import { callerDenied } from '../lib/authorizationDenial';
import { issuingKeyProject } from '../lib/onBehalfOf';
import { findRequestProject } from '../lib/requestRows';
import { actorMismatch } from '../lib/servedActorNaming';
import type { ResolvedCredential } from './authOnBehalfOf';
import { scopeSrn } from './authProjectResolvers';

/** Naming an actor takes what minting their token does. */
const assertMayServe = async (args: {
  caller: AuthUser;
  projectPublicId: string;
  actorId: string;
}): Promise<void> => {
  const { caller, projectPublicId, actorId } = args;
  const target = {
    projectPublicId,
    resourceType: 'actor',
    resourceId: actorId,
  };
  const action = 'actors:CreateActorToken';
  if (await caller.resolveProjectIds({ ...target, action })) return;
  throw callerDenied({
    authUser: caller,
    action,
    resource: scopeSrn(target),
  });
};

const assertProjectActor = async (args: {
  projectPublicId: string;
  actorId: string;
}): Promise<void> => {
  const project = await findRequestProject(args.projectPublicId);
  const actor =
    project &&
    (await findActor({
      where: { publicId: args.actorId, projectId: project.id },
      attributes: ['publicId'],
    }));
  if (!actor) throw actorHeaderInvalid('actor');
};

/**
 * A request whose header names an actor serves that actor, as one on the
 * actor's own token does: confined to their items, under the credential's own
 * authority capped by the project's `actor_policy_ids`. A request that already
 * serves an actor may name that one only.
 */
export const withActorHeader = async <T extends ResolvedCredential>(args: {
  headers: Record<string, string | string[] | undefined>;
  resolved: T;
  /** The credential's authority, before it serves anyone. */
  authorize: (resolved: T) => Promise<AuthUser | undefined>;
}): Promise<T> => {
  const { resolved } = args;
  const { authUser } = resolved;
  const named = requestActorId(args.headers);
  if (named === undefined) return resolved;
  const actorId = await currentActorId(named);
  if (authUser.actor) {
    if (actorId === (await currentActorId(authUser.actor))) return resolved;
    throw actorMismatch(authUser.actor);
  }
  const projectPublicId = issuingKeyProject(authUser);
  if (!projectPublicId) throw actorHeaderInvalid('credential');
  if (!named) throw actorHeaderInvalid('actor');
  const caller = await args.authorize(resolved);
  if (!caller) return resolved;
  await assertMayServe({ caller, projectPublicId, actorId });
  await assertProjectActor({ projectPublicId, actorId });
  return {
    ...resolved,
    authUser: {
      ...authUser,
      actor: actorId,
      onBehalfOf: {
        tool_id: null,
        agent_id: null,
        generation_id: null,
        work_id: null,
        session_id: null,
        ...authUser.onBehalfOf,
        actor_id: actorId,
      },
      terms: {
        ...authUser.terms,
        pinned: projectPublicId,
        caps: [
          ...authUser.terms.caps,
          { kind: 'project_actors', project: projectPublicId, actor: actorId },
        ],
      },
    },
  };
};
