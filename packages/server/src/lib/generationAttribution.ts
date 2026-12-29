import type { AuthUser } from '../Context';
import { db } from '../db';
import { DomainError, notFound } from '../errors';
import { actorGroupOf, actorGroupOfWork } from './actorGroupCaps';
import { withActorGroup } from './actorGroupContext';
import { findActor, followActor } from './actorResolution';
import type { ConversationWindow } from './conversationWindow';
import {
  NO_PROVENANCE,
  type ProvenanceCounts,
  replayedProvenanceColumns,
} from './generationProvenance';
import { assertNamesServedActor, mayRunForActor } from './servedActorNaming';
import { projectSrn } from './srnNames';
import { readStepTagBags } from './systemTaggedRecords';
import {
  pinServerIdentityToolContext,
  type ServerToolContextIdentity,
} from './toolContext';
import { assertAllowedUnder } from './turnAuthority';
import { type WorkAuthority } from './workAuthority';

/** The end-user columns of a generation's record. */
export type EndUserAttribution = {
  startedByActorId: number | null;
  sessionId: number | null;
  actorGroupPublicId: string | null;
};

/**
 * Who a generation runs for, as its entry point names it: a session, whose
 * actor is the end user, or an actor alone where no session exists (an ingest
 * made on an end user's behalf). Public ids.
 */
export type GenerationEndUser = {
  sessionId?: string | null;
  actorId?: string | null;
};

/**
 * The end user of a call with the group its authority acts in
 * (`actorGroupOfWork`), required so a new call site says which.
 */
export type CallEndUser = GenerationEndUser & { actorGroupId: string | null };

type ResolvedEndUser = {
  actor: { id: number; publicId: string; externalId: string | null } | null;
  session: { id: number; actorGroupId: string | null } | null;
};

const NO_END_USER: ResolvedEndUser = { actor: null, session: null };

const endUserActor = (
  actor: InstanceType<(typeof db)['Actor']> | null
): ResolvedEndUser['actor'] => {
  if (!actor) return null;
  return {
    id: actor.id as number,
    publicId: actor.publicId,
    externalId: actor.externalId ?? null,
  };
};

const endUserSession = (
  session: InstanceType<typeof db.Session> | null
): ResolvedEndUser['session'] => {
  return session
    ? {
        id: session.id as number,
        actorGroupId: session.actorGroupPublicId ?? null,
      }
    : null;
};

/**
 * The one answer to who a generation runs for, read by its record, its actor
 * quotas, its rollout split and its pinned tool identity alike.
 *
 * The actor is the one named, else the session's: a session turn names the
 * author of the message it answers, which its entry point validated in the
 * session's project (`requireCallerActor`). Scoped to `projectId` when given.
 * Unresolvable ids yield nulls rather than throwing: entry points validate up
 * front, and losing a dimension later must not block the work being metered.
 */
export const resolveGenerationEndUser = async (
  args: GenerationEndUser & { projectId?: number }
): Promise<ResolvedEndUser> => {
  const scope =
    args.projectId === undefined ? {} : { projectId: args.projectId };
  const session = args.sessionId
    ? await db.Session.findOne({
        where: { publicId: args.sessionId, ...scope },
        include: [{ model: db.Actor, as: 'actor' }],
      })
    : null;
  if (args.sessionId && !session) return NO_END_USER;
  const actor = args.actorId
    ? await findActor({
        where: {
          publicId: args.actorId,
          ...(session ? { projectId: session.projectId } : scope),
        },
      })
    : await followActor(session?.actor ?? null);
  return {
    session: endUserSession(session),
    actor: endUserActor(actor),
  };
};

const isActorOf = async (args: {
  session: InstanceType<(typeof db)['Session']>;
  actorDbId: number | undefined;
}): Promise<boolean> => {
  const own = await followActor(args.session.actor ?? null);
  return own?.id === args.actorDbId;
};

/** The session a caller names; one its authority may not run for names nothing. */
const requireCallerSession = async (args: {
  sessionId: string;
  projectId: number;
  authority: WorkAuthority | null;
}): Promise<InstanceType<(typeof db)['Session']>> => {
  const session = await db.Session.findOne({
    where: { publicId: args.sessionId, projectId: args.projectId },
    include: [{ model: db.Actor, as: 'actor' }],
  });
  const reached =
    session !== null &&
    (await mayRunForActor({
      authority: args.authority,
      actorId: session.actor?.publicId ?? null,
    }));
  if (!reached) {
    throw new DomainError(
      'SESSION_NOT_FOUND',
      `Session '${args.sessionId}' not found.`
    );
  }
  return session;
};

/**
 * Validates the end user a caller names on an entry point that accepts one:
 * each id must exist in `projectId`, an actor beside a session must be that
 * session's own, and an authority serving an actor names no other's.
 */
export const assertCallerEndUser = async (
  args: GenerationEndUser & {
    projectId: number;
    authority: WorkAuthority | null;
  }
): Promise<void> => {
  const { sessionId, projectId, authority } = args;
  const session = sessionId
    ? await requireCallerSession({ sessionId, projectId, authority })
    : null;
  if (!args.actorId) return;
  await assertNamesServedActor({
    authority: args.authority,
    actorId: args.actorId,
  });
  const actor = await findActor({
    where: { publicId: args.actorId, projectId: args.projectId },
  });
  if (!actor) {
    throw new DomainError(
      'ACTOR_NOT_FOUND',
      `Actor '${args.actorId}' not found.`
    );
  }
  if (session && !(await isActorOf({ session, actorDbId: actor.id }))) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `Actor '${args.actorId}' is not the actor of session '${args.sessionId}'.`,
      { actor_id: args.actorId, session_id: args.sessionId }
    );
  }
};

/**
 * The group a call acts in: its authority's, else its session's. Read in
 * `projectId` only, so another tenant's group is never charged.
 */
const resolveCallActorGroup = async (args: {
  actorGroupId: string | null;
  session: ResolvedEndUser['session'];
  projectId: number;
}): Promise<string | null> => {
  const publicId = args.actorGroupId ?? args.session?.actorGroupId ?? null;
  if (!publicId) return null;
  const group = await db.ActorGroup.findOne({
    where: { publicId, projectId: args.projectId },
    attributes: ['publicId'],
  });
  return group?.publicId ?? null;
};

/** The end user of a call and the group it acts in, in `projectId` only. */
export const resolveCallEndUser = async (
  args: CallEndUser & { projectId: number }
): Promise<ResolvedEndUser & { actorGroupPublicId: string | null }> => {
  const { actor, session } = await resolveGenerationEndUser(args);
  return {
    actor,
    session,
    actorGroupPublicId: await resolveCallActorGroup({ ...args, session }),
  };
};

/**
 * The end-user attribution a generation's usage event carries, scoped to the
 * generation's project so attribution can never point across tenants.
 */
export const resolveEndUserAttribution = async (
  args: GenerationEndUser & {
    projectId: number;
    authority: WorkAuthority | null;
  }
): Promise<EndUserAttribution> => {
  const { authority, ...endUser } = args;
  const resolved = await resolveCallEndUser({
    ...endUser,
    actorGroupId: actorGroupOfWork(authority),
  });
  return {
    startedByActorId: resolved.actor?.id ?? null,
    sessionId: resolved.session?.id ?? null,
    actorGroupPublicId: resolved.actorGroupPublicId,
  };
};

/**
 * A turn with no session or actor of its own runs for the actor its authority
 * serves, so work started for an actor (a playbook case) reaches every
 * generation it starts, however deep.
 */
export const withServedActor = <
  T extends {
    sessionId?: string;
    actorId?: string;
    authority: WorkAuthority | null;
  },
>(
  args: T
): T => {
  if (args.sessionId || args.actorId || !args.authority?.actor) return args;
  return { ...args, actorId: args.authority.actor };
};

/**
 * A turn acts in the group its session or its authority names, held to the
 * group's policies and refused unless its actor is a member.
 */
export const withTurnActorGroup = async <
  T extends {
    sessionId?: string;
    actorId?: string;
    authority: WorkAuthority | null;
  },
>(
  args: T
): Promise<T> => {
  if (!args.sessionId && !actorGroupOf(args.authority?.caps)) return args;
  const { actor, session } = await resolveGenerationEndUser(args);
  const authority = await withActorGroup({
    authority: args.authority,
    sessionGroup: session?.actorGroupId ?? null,
    actor: actor?.publicId ?? null,
  });
  return { ...args, authority };
};

/** The session that began a generation's chain: its own, else its chain's. */
const originSessionOf = (args: {
  sessionId?: string | null;
  authority: WorkAuthority | null;
}): string | null => {
  return args.sessionId || args.authority?.originSession || null;
};

/**
 * A session turn begins its chain at its session; its authority carries that
 * origin into every generation its tools start, however deep.
 */
export const withOriginSession = <
  T extends { sessionId?: string; authority: WorkAuthority | null },
>(
  args: T
): T => {
  if (!args.authority) return args;
  const originSession = originSessionOf(args);
  return { ...args, authority: { ...args.authority, originSession } };
};

/** The `originSessionId` column: the chain's session when it is in `projectId`. */
export const originSessionColumn = async (args: {
  sessionId?: string | null;
  authority: WorkAuthority | null;
  projectId: number;
}): Promise<number | null> => {
  const publicId = originSessionOf(args);
  if (!publicId) return null;
  const session = await db.Session.findOne({
    where: { publicId, projectId: args.projectId },
    attributes: ['id'],
  });
  return (session?.id as number | undefined) ?? null;
};

/**
 * Resolves the trusted identity `pinServerIdentityToolContext` stamps into a
 * generation's `tool_context`. `sessionId` is a typed argument set only
 * by server code, never read from a caller bag, so it is stamped even when the
 * session row has already been deleted mid-flight; the actor keys come from the
 * session's actor link, or from the actor named alone.
 */
export const resolveServerToolContextIdentity = async (
  args: GenerationEndUser
): Promise<ServerToolContextIdentity | null> => {
  if (!args.sessionId && !args.actorId) return null;
  const { actor } = await resolveGenerationEndUser(args);
  if (!args.sessionId && !actor) return null;
  return {
    ...(args.sessionId ? { sessionId: args.sessionId } : {}),
    actorId: actor?.publicId,
    actorExternalId: actor?.externalId ?? undefined,
  };
};

/**
 * An actor a caller names for work in `projectId`: the one its authority
 * serves, when it serves one; it must exist there and the caller must be able
 * to read it (`actors:GetActor`).
 */
export const requireCallerActor = async (args: {
  actorId: unknown;
  projectId: number;
  authority: WorkAuthority | null;
  caller?: AuthUser;
}): Promise<{ publicId: string; externalId: string | null }> => {
  if (typeof args.actorId !== 'string') {
    throw new DomainError('VALIDATION_FAILED', 'actor_id must be a string.', {
      field: 'actor_id',
    });
  }
  await assertNamesServedActor({
    authority: args.authority,
    actorId: args.actorId,
  });
  const { actor } = await resolveGenerationEndUser({
    actorId: args.actorId,
    projectId: args.projectId,
  });
  if (!actor) {
    throw new DomainError(
      'ACTOR_NOT_FOUND',
      `Actor '${args.actorId}' not found.`
    );
  }
  const project = await db.Project.findByPk(args.projectId, {
    attributes: ['publicId'],
  });
  const projectPublicId = (project?.publicId as string | undefined) ?? '';
  await assertAllowedUnder({
    authority: args.authority,
    caller: args.caller,
    checks: [
      {
        projectPublicId,
        action: 'actors:GetActor',
        resource: projectSrn({
          projectId: projectPublicId,
          type: 'actor',
          id: actor.publicId,
        }),
        ...(await readStepTagBags({
          steps: [{ type: 'actor', id: actor.publicId }],
        })),
      },
    ],
  });
  return { publicId: actor.publicId, externalId: actor.externalId };
};

/**
 * The bag a direct call with no session forwards when its caller names an
 * actor (`requireCallerActor`): its identity is stamped as a session's would
 * be, so the identity keys stay server-derived.
 */
export const pinCallerActorToolContext = async (args: {
  toolContext?: Record<string, string>;
  actorId: unknown;
  projectId: number;
  authority: WorkAuthority | null;
  caller?: AuthUser;
}): Promise<Record<string, string> | undefined> => {
  if (args.actorId === undefined) return args.toolContext;
  const actor = await requireCallerActor(args);
  return pinServerIdentityToolContext({
    toolContext: args.toolContext,
    identity: {
      actorId: actor.publicId,
      actorExternalId: actor.externalId ?? undefined,
    },
  });
};

export type GenerationAttribution = {
  // Usage attribution, stored as typed columns. Server-supplied on every path
  // that has them; a caller cannot reach these.
  actionId?: string | null;
  triggerId?: string | null;
  orchestrationRunId?: string | null;
  nodeId?: string | null;
  // The node's retry attempt, so a retried node's generations are told apart
  // rather than inferred from creation order. Set only by the orchestration
  // agent-node path; null everywhere else.
  nodeAttempt?: number | null;
  agentVersion?: number | null;
  // The workload behind the generation when it is not production traffic
  // (`eval`). Read back at metering time onto the usage event's own `source`
  // column (the evaluations module doc).
  source?: string | null;
};

// Normalizes the optional attribution args to their column values, so the
// create call below states each column once.
export const attributionColumns = (args: GenerationAttribution) => {
  return {
    actionId: args.actionId ?? null,
    triggerId: args.triggerId ?? null,
    orchestrationRunId: args.orchestrationRunId ?? null,
    nodeId: args.nodeId ?? null,
    nodeAttempt: args.nodeAttempt ?? null,
    agentVersion: args.agentVersion ?? null,
    source: args.source ?? null,
  };
};

/**
 * The conversation a turn answers: its public id, the `position` of the first
 * and last message the turn read (its reply is stored after the last), and the
 * provenance counts the messages it is sent carry.
 */
export type GenerationConversation = {
  id: string;
  firstPosition: number;
  snapshotPosition: number;
  /** The messages the turn read, stored instead of a copy of them. */
  window: ConversationWindow;
  replayed: ProvenanceCounts;
};

/**
 * The conversation columns of a turn's record. The conversation is resolved by
 * public id rather than threaded as an internal id: every other caller of
 * `createGenerationRecord` speaks in public ids, and a conversation that no
 * longer exists simply leaves the column null.
 */
export const conversationColumns = async (
  conversation?: GenerationConversation
): Promise<
  {
    conversationId: number | null;
    conversationSnapshotPosition: number | null;
    conversationWindow: ConversationWindow | null;
    replyPending: boolean;
  } & ReturnType<typeof replayedProvenanceColumns>
> => {
  const row = conversation
    ? await db.Conversation.findOne({
        where: { publicId: conversation.id },
        attributes: ['id'],
      })
    : null;
  return {
    conversationId: (row?.id as number | undefined) ?? null,
    conversationSnapshotPosition: conversation?.snapshotPosition ?? null,
    conversationWindow: conversation?.window ?? null,
    replyPending: row !== null,
    ...replayedProvenanceColumns(conversation?.replayed ?? NO_PROVENANCE),
  };
};

const findInitiatorGeneration = async (args: {
  initiatorGenerationId?: string | null;
  projectId: number;
}): Promise<InstanceType<(typeof db)['Generation']> | null> => {
  if (!args.initiatorGenerationId) {
    return null;
  }

  const initiatorGeneration = await db.Generation.findOne({
    where: {
      publicId: args.initiatorGenerationId,
      projectId: args.projectId,
    },
  });

  if (!initiatorGeneration) {
    throw notFound({ noun: 'Generation', id: args.initiatorGenerationId });
  }

  return initiatorGeneration;
};

/**
 * The generation a new one names as its initiator: the declared one, which
 * must exist in `projectId`, else the generation whose tool started it, when
 * that one is in `projectId` too.
 */
export const findRecordedInitiator = async (args: {
  initiatorGenerationId?: string | null;
  callingGenerationId?: string | null;
  projectId: number;
}): Promise<InstanceType<(typeof db)['Generation']> | null> => {
  if (args.initiatorGenerationId || !args.callingGenerationId) {
    return findInitiatorGeneration(args);
  }
  return db.Generation.findOne({
    where: { publicId: args.callingGenerationId, projectId: args.projectId },
  });
};
