import { db } from '../db';

/**
 * How many channels, routes and addresses of the agent's own project answer
 * with it. Another project's never block: they reach it through a share.
 */
export const countChannelActions = async (args: {
  agentId: number;
  projectId: number;
}): Promise<number> => {
  const counts = await Promise.all([
    db.Channel.count({ where: args }),
    db.ChannelRoute.count({ where: args }),
    db.Address.count({ where: args }),
  ]);
  return counts.reduce((sum, count) => {
    return sum + count;
  }, 0);
};
