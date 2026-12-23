import type { db } from '../db';
import { resourceWorkAuthority } from './resourceWork';
import type { WorkAuthority } from './workAuthority';
import { startOf } from './writerRule';

/**
 * The authority a channel answers under: itself, acting for nobody, allowed
 * the agents it names. A person writing to it lends it no permission.
 */
export const channelAuthority = (args: {
  channel: Pick<InstanceType<(typeof db)['Channel']>, 'publicId' | 'projectId'>;
  agentId: string;
}): Promise<WorkAuthority> => {
  return resourceWorkAuthority({
    carrier: 'channels',
    id: args.channel.publicId,
    projectId: args.channel.projectId,
    startedBy: null,
    starts: [startOf({ type: 'agent', id: args.agentId })],
  });
};
