import { db } from '../db';
import type { PolicyDocument } from './iam';
import { projectSrn } from './srnNames';
import { startCheck } from './startActions';

/** What a turn in a session takes (`gateGenerationStart`). */
const SESSION_TURN_ACTION = 'agents:SendSessionMessage';

type ActionRow = { agentPublicId: string | null };

/**
 * What a channel may do: start each agent that it, its active routes or an
 * address of its kind names, by itself or in a session the channel opened, and
 * nothing else. `null` once it is deleted.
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
      where: { channelId: channel.id, active: true },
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
  const projectPublicId = channel.project.publicId;
  const statements = await Promise.all(
    [...agentIds].map(async (id) => {
      const { action, resource } = await startCheck({
        type: 'agent',
        id,
        projectPublicId,
      });
      return [
        { effect: 'Allow' as const, action: [action], resource: [resource] },
        {
          effect: 'Allow' as const,
          action: [SESSION_TURN_ACTION],
          resource: [
            `${projectSrn({
              projectId: projectPublicId,
              type: 'session',
              parent: { type: 'agent', id },
            })}/*`,
          ],
          condition: {
            StringEquals: { 'iam:SystemTag/channel': publicId },
          },
        },
      ];
    })
  );
  return { statement: statements.flat() };
};
