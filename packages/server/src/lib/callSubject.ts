import createDebug from 'debug';

import type { AuthUser } from '../Context';
import { db } from '../db';
import { actorGroupOf, actorGroupOfWork } from './actorGroupCaps';
import { type EndUserPayer, endUserPayer } from './actorSpendBindings';
import { type CallEndUser, resolveCallEndUser } from './generationAttribution';
import { projectScopeWhere } from './projectScope';
import { asSqlRow } from './sqlRow';
import type { WorkAuthority } from './workAuthority';

/**
 * Who a call is and who pays for it, resolved once where the call is admitted
 * and carried with it. Every admission check (quota, actor and organization
 * spend) and every usage charge reads it; this module is the only place a
 * call's actor, its group or its paying account is resolved
 * (`tests/harness/callSubjectChokepoint.test.mjs`).
 */

const log = createDebug('naturali-engine:callSubject');

export type SubjectRow = { id: number; publicId: string };

export type CallSubject = {
  projectId: number;
  /** The credential the call arrived on; null for work no key sent. */
  apiKeyPublicId: string | null;
  agent: SubjectRow | null;
  actor: SubjectRow | null;
  /** Public id of the group the call acts in; null outside any. */
  actorGroupPublicId: string | null;
  /** Who the project's actor spend binding charges; null for no end user. */
  payer: EndUserPayer | null;
};

/** A call in a group's context is paid by the group, any other by its actor. */
export const payerOf = (
  args: Pick<CallSubject, 'actor' | 'actorGroupPublicId'>
): EndUserPayer | null => {
  if (args.actorGroupPublicId) {
    return endUserPayer({
      type: 'actor_group',
      publicId: args.actorGroupPublicId,
    });
  }
  return args.actor
    ? endUserPayer({ type: 'actor', publicId: args.actor.publicId })
    : null;
};

/** The one place a subject is built, so its payer always follows its group. */
const subjectWithPayer = (args: Omit<CallSubject, 'payer'>): CallSubject => {
  return { ...args, payer: payerOf(args) };
};

/** A call no agent runs and no end user makes: the project's own spend. */
export const projectSubject = (args: {
  projectId: number;
  apiKeyPublicId: string | null;
}): CallSubject => {
  return subjectWithPayer({
    projectId: args.projectId,
    apiKeyPublicId: args.apiKeyPublicId,
    agent: null,
    actor: null,
    actorGroupPublicId: null,
  });
};

/**
 * The subject of a call whose agent and actor are already rows of its project,
 * such as a turn's: read off its `agent_id`, `started_by_actor_id` and
 * `actor_group_public_id`. A turn's actor joined into another since
 * (`lib/actorUnion.ts`) spends as the one that stays.
 */
export const subjectOfRows = async (args: {
  projectId: number;
  agentId: number | null;
  actorId: number | null;
  actorGroupPublicId: string | null;
}): Promise<CallSubject> => {
  const { projectId, agentId, actorId, actorGroupPublicId } = args;
  log(
    'subjectOfRows: project=%d agent=%s actor=%s',
    projectId,
    agentId,
    actorId
  );
  if (agentId === null && actorId === null) {
    return subjectWithPayer({
      projectId,
      apiKeyPublicId: null,
      agent: null,
      actor: null,
      actorGroupPublicId,
    });
  }
  const [rows] = await db.sequelize.query(
    `SELECT (SELECT public_id FROM agents WHERE id = :agentId) AS "agent",
            y.id AS "actorId", y.public_id AS "actor"
       FROM (SELECT 1) AS one
       LEFT JOIN actors x ON x.id = :actorId
       LEFT JOIN actors y ON y.id = COALESCE(x.merged_into_id, x.id)`,
    { replacements: { agentId, actorId } }
  );
  const row = asSqlRow(rows[0]);
  const ref = (id: number | null, publicId: unknown): SubjectRow | null => {
    return id !== null && typeof publicId === 'string'
      ? { id, publicId }
      : null;
  };
  return subjectWithPayer({
    projectId,
    apiKeyPublicId: null,
    agent: ref(agentId, row.agent),
    actor: ref(row.actorId === null ? null : Number(row.actorId), row.actor),
    actorGroupPublicId,
  });
};

/**
 * The subject of work a generation of `projectId` asked for after its turn
 * admitted it, such as a memory write: the generation's agent, actor and group. A
 * public id naming no generation of the project names the project alone.
 */
export const subjectOfGeneration = async (args: {
  projectId: number;
  generationPublicId: string;
}): Promise<CallSubject> => {
  const generation = await db.Generation.findOne({
    where: { publicId: args.generationPublicId, projectId: args.projectId },
    attributes: ['agentId', 'startedByActorId', 'actorGroupPublicId'],
  });
  return subjectOfRows({
    projectId: args.projectId,
    agentId: generation?.agentId ?? null,
    actorId: generation?.startedByActorId ?? null,
    actorGroupPublicId: generation?.actorGroupPublicId ?? null,
  });
};

/**
 * The subject of a call made for an end user its entry point names, in
 * `projectId` only, with the session it names. An id that does not resolve
 * names no one.
 */
export const resolveEndUserSubject = async (args: {
  projectId: number;
  agent: SubjectRow | null;
  endUser: CallEndUser;
}): Promise<{ subject: CallSubject; sessionId: number | null }> => {
  log('resolveEndUserSubject: project=%d', args.projectId);
  const { actor, session, actorGroupPublicId } = await resolveCallEndUser({
    ...args.endUser,
    projectId: args.projectId,
  });
  return {
    subject: subjectWithPayer({
      projectId: args.projectId,
      apiKeyPublicId: null,
      agent: args.agent,
      actor: actor && { id: actor.id, publicId: actor.publicId },
      actorGroupPublicId,
    }),
    sessionId: session?.id ?? null,
  };
};

/**
 * The subject of spend a request makes in `projectId` with no turn of its own,
 * such as a chat completion or an embedding: the actor the request serves, in
 * the group it acts in, else the project alone.
 */
export const requestSubject = async (args: {
  projectId: number;
  caller: Pick<AuthUser, 'actor' | 'terms'> | undefined;
}): Promise<CallSubject> => {
  const actorId = args.caller?.actor;
  if (!actorId) {
    return projectSubject({ projectId: args.projectId, apiKeyPublicId: null });
  }
  const { subject } = await resolveEndUserSubject({
    projectId: args.projectId,
    agent: null,
    endUser: {
      actorId,
      actorGroupId: actorGroupOf(args.caller?.terms.caps)?.group ?? null,
    },
  });
  return subject;
};

export type GenerationSpendRequest = {
  agentId: string;
  projectIds?: number[];
  runProjectId?: number;
  sessionId?: string;
  actorId?: string;
  /** What the turn runs under, which may name the group it acts in. */
  authority: WorkAuthority | null;
};

/**
 * The subject of a new turn: a turn run in a named project spends in it,
 * whoever owns the agent, and its actor is resolved in that project only, so
 * an id from another tenant never names a payer. `null` when the agent does
 * not resolve, which the turn's own lookup answers.
 */
export const resolveGenerationSubject = async (
  args: GenerationSpendRequest
): Promise<CallSubject | null> => {
  log('resolveGenerationSubject: agent=%s', args.agentId);
  const agentWhere: Record<string, unknown> = { publicId: args.agentId };
  if (args.runProjectId === undefined) {
    Object.assign(
      agentWhere,
      projectScopeWhere({ projectIds: args.projectIds })
    );
  }
  const agent = await db.Agent.findOne({
    where: agentWhere,
    attributes: ['id', 'projectId', 'publicId'],
  });
  if (!agent) return null;
  const { subject } = await resolveEndUserSubject({
    projectId: args.runProjectId ?? agent.projectId,
    agent: { id: agent.id as number, publicId: agent.publicId },
    endUser: {
      sessionId: args.sessionId,
      actorId: args.actorId,
      actorGroupId: actorGroupOfWork(args.authority),
    },
  });
  return subject;
};
