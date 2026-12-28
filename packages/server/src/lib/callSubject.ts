import createDebug from 'debug';

import { db } from '../db';
import { actorPayerKey } from './actorSpendBindings';
import {
  type GenerationEndUser,
  resolveGenerationEndUser,
} from './generationAttribution';
import { projectScopeWhere } from './projectScope';
import { asSqlRow } from './sqlRow';

/**
 * Who a call is and who pays for it, resolved once where the call is admitted
 * and carried with it. Every admission check (quota, actor and organization
 * spend) and every usage charge reads it; this module is the only place a
 * call's actor or its paying account is resolved
 * (`tests/harness/callSubjectChokepoint.test.mjs`).
 */

const log = createDebug('naturali-engine:callSubject');

export type SubjectRow = { id: number; publicId: string };

/** An actor and the account it pays from in its project's actor spend binding. */
export type SubjectActor = SubjectRow & { accountKey: string };

export type CallSubject = {
  projectId: number;
  /** The credential the call arrived on; null for work no key sent. */
  apiKeyPublicId: string | null;
  agent: SubjectRow | null;
  actor: SubjectActor | null;
};

const subjectActor = (actor: SubjectRow | null): SubjectActor | null => {
  if (!actor) return null;
  return {
    id: actor.id,
    publicId: actor.publicId,
    accountKey: actorPayerKey(actor.publicId),
  };
};

/** A call no agent runs and no end user makes: the project's own spend. */
export const projectSubject = (args: {
  projectId: number;
  apiKeyPublicId: string | null;
}): CallSubject => {
  return {
    projectId: args.projectId,
    apiKeyPublicId: args.apiKeyPublicId,
    agent: null,
    actor: null,
  };
};

/**
 * The subject of a call whose agent and actor are already rows of its project,
 * such as a turn's: read off its `agent_id` and `started_by_actor_id`.
 */
export const subjectOfRows = async (args: {
  projectId: number;
  agentId: number | null;
  actorId: number | null;
}): Promise<CallSubject> => {
  const { projectId, agentId, actorId } = args;
  log(
    'subjectOfRows: project=%d agent=%s actor=%s',
    projectId,
    agentId,
    actorId
  );
  if (agentId === null && actorId === null) {
    return projectSubject({ projectId, apiKeyPublicId: null });
  }
  const [rows] = await db.sequelize.query(
    `SELECT (SELECT public_id FROM agents WHERE id = :agentId) AS "agent",
            (SELECT public_id FROM actors WHERE id = :actorId) AS "actor"`,
    { replacements: { agentId, actorId } }
  );
  const row = asSqlRow(rows[0]);
  const ref = (id: number | null, publicId: unknown): SubjectRow | null => {
    return id !== null && typeof publicId === 'string'
      ? { id, publicId }
      : null;
  };
  return {
    projectId,
    apiKeyPublicId: null,
    agent: ref(agentId, row.agent),
    actor: subjectActor(ref(actorId, row.actor)),
  };
};

/**
 * The subject of work a generation of `projectId` asked for after its turn
 * admitted it, such as a memory write: the generation's agent and actor. A
 * public id naming no generation of the project names the project alone.
 */
export const subjectOfGeneration = async (args: {
  projectId: number;
  generationPublicId: string;
}): Promise<CallSubject> => {
  const generation = await db.Generation.findOne({
    where: { publicId: args.generationPublicId, projectId: args.projectId },
    attributes: ['agentId', 'startedByActorId'],
  });
  return subjectOfRows({
    projectId: args.projectId,
    agentId: generation?.agentId ?? null,
    actorId: generation?.startedByActorId ?? null,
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
  endUser: GenerationEndUser;
}): Promise<{ subject: CallSubject; sessionId: number | null }> => {
  log('resolveEndUserSubject: project=%d', args.projectId);
  const { actor, session } = await resolveGenerationEndUser({
    ...args.endUser,
    projectId: args.projectId,
  });
  return {
    subject: {
      projectId: args.projectId,
      apiKeyPublicId: null,
      agent: args.agent,
      actor: subjectActor(actor),
    },
    sessionId: session?.id ?? null,
  };
};

export type GenerationSpendRequest = {
  agentId: string;
  projectIds?: number[];
  runProjectId?: number;
  sessionId?: string;
  actorId?: string;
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
    endUser: { sessionId: args.sessionId, actorId: args.actorId },
  });
  return subject;
};
