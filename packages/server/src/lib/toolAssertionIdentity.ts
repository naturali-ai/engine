import { db } from '../db';
import { resolveSenderAuthority } from './assertionSender';
import type { ToolAssertionIdentity } from './toolAssertion';
import type { ToolExecutionMeter } from './usageToolRecording';

/** Who a metered tool call's assertion names, whatever its transport. */
export const toolAssertionIdentityOf = async (args: {
  meter: ToolExecutionMeter;
  toolContext?: Record<string, string>;
  forwardPrincipal: boolean;
}): Promise<ToolAssertionIdentity> => {
  const project = await db.Project.findByPk(args.meter.projectId, {
    attributes: ['publicId'],
  });
  if (!project) {
    throw new Error(`Tool project ${args.meter.projectId} does not exist.`);
  }
  return {
    toolId: args.meter.toolId,
    projectId: project.publicId,
    agentId: args.meter.attribution.agentId,
    generationId: args.meter.attribution.generationId,
    workId: args.meter.workId,
    context: args.toolContext,
    authority: await resolveSenderAuthority({
      sender: args.meter.sender,
      projectPublicId: project.publicId,
    }),
    forwardPrincipal: args.forwardPrincipal,
  };
};
