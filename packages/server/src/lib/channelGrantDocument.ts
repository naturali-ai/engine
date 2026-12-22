import { db } from '../db';
import { carriedResource } from './carriedResource';
import type { PolicyDocument } from './iam';
import { startTarget } from './startActions';

type ActionRow = { agentPublicId: string | null };

/**
 * What a channel may do: start each agent that it, its active routes or an
 * address of its kind names, and nothing else. `null` once it is deleted.
 */
export const channelGrantDocument = async (
  publicId: string
): Promise<PolicyDocument | null> => {
  const channel = await db.Channel.findOne({
    where: { publicId },
    include: [{ model: db.Project, as: 'project', attributes: ['publicId'] }],
  });
  if (!channel) return null;
  const [routes, addresses]: [ActionRow[], ActionRow[]] = await Promise.all([
    db.ChannelRoute.findAll({
      where: { channelId: channel.id, status: 'active' },
      attributes: ['agentPublicId'],
    }),
    db.Address.findAll({
      where: { projectId: channel.projectId, kind: channel.kind },
      group: ['agentPublicId'],
      attributes: ['agentPublicId'],
    }),
  ]);
  const agentIds = new Set(
    [channel, ...routes, ...addresses].flatMap(({ agentPublicId }) => {
      return agentPublicId === null ? [] : [agentPublicId];
    })
  );
  return {
    statement: await Promise.all(
      [...agentIds].map(async (id) => {
        const { action, type } = startTarget({ type: 'agent', id });
        return {
          effect: 'Allow' as const,
          action: [action],
          resource: [
            await carriedResource({
              projectPublicId: channel.project.publicId,
              target: { resourceType: type, resourceId: id },
            }),
          ],
        };
      })
    ),
  };
};
