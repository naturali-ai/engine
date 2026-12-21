import { db } from '../db';
import { resolveGenerationEndUser } from './generationAttribution';
import { projectScopeWhere } from './projectScope';

export type GenerationSpendRequest = {
  agentId: string;
  projectIds?: number[];
  runProjectId?: number;
  sessionId?: string;
  actorId?: string;
};

export type GenerationSpender = {
  projectId: number;
  agent: { id: number; publicId: string };
  actor: { id: number; publicId: string } | null;
};

/**
 * The project a new turn spends in and who spends there, the one answer its
 * quotas and its actor's spend binding read: a turn run in a named project
 * spends in it, whoever owns the agent. The actor is resolved in that project
 * only, so an id from another tenant never names a spender. `null` when the
 * agent does not resolve, which the turn's own lookup answers.
 */
export const resolveGenerationSpender = async (
  args: GenerationSpendRequest
): Promise<GenerationSpender | null> => {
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
  const projectId = args.runProjectId ?? agent.projectId;
  const { actor } = await resolveGenerationEndUser({
    projectId,
    sessionId: args.sessionId,
    actorId: args.actorId,
  });
  return {
    projectId,
    agent: { id: agent.id as number, publicId: agent.publicId },
    actor: actor ? { id: actor.id, publicId: actor.publicId } : null,
  };
};
