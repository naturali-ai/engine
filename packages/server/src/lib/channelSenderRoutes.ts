import {
  type ActionFields,
  actionOf,
  type NoAction,
  runsAgent,
} from './channelActions';
import type { ChannelDefinition } from './channelDefinition';
import { readsSender } from './channelPredicates';

/** The route fields precedence and the sender rule read. */
export type RouteShape = {
  /** Empty for one not stored yet. */
  publicId: string;
  surface: string | null;
  match: Record<string, unknown>;
  priority: number;
  createdAt: Date;
  agentId: number | null;
  agentPublicId: string | null;
  action: object;
};

/** The higher number first; 0 when they tie. */
const descending = (a: number, b: number): number => {
  return b - a;
};

/**
 * Which of two matching routes decides: more predicates, then a named surface,
 * then priority, then the older one, then the lower id, so the order rows are
 * read in never decides.
 */
export const compareRoutes = (a: RouteShape, b: RouteShape): number => {
  return (
    descending(Object.keys(a.match).length, Object.keys(b.match).length) ||
    descending(Number(a.surface !== null), Number(b.surface !== null)) ||
    descending(a.priority, b.priority) ||
    a.createdAt.getTime() - b.createdAt.getTime() ||
    (a.publicId < b.publicId ? -1 : 1)
  );
};

export type SenderRouteConflict = {
  surface: string;
  action: ActionFields['action'];
  agent_id: string | null;
};

type RouteReading = {
  route: RouteShape;
  bySender: boolean;
  /** Its predicates on the conversation, the same for everyone in it. */
  conversation: Map<string, unknown>;
};

const readRoute = (args: {
  definition: ChannelDefinition;
  route: RouteShape;
}): RouteReading => {
  const { definition, route } = args;
  const conversation = Object.entries(route.match).filter(([name]) => {
    return !readsSender({ definition, name });
  });
  return {
    route,
    bySender: conversation.length < Object.keys(route.match).length,
    conversation: new Map(conversation),
  };
};

/** Whether one conversation can match both: no predicate contradicts. */
const overlaps = (a: RouteReading, b: RouteReading): boolean => {
  return [...b.conversation].every(([name, value]) => {
    return !a.conversation.has(name) || a.conversation.get(name) === value;
  });
};

/** Whether every conversation matching `a` matches `b`. */
const implies = (a: RouteReading, b: RouteReading): boolean => {
  return [...b.conversation].every(([name, value]) => {
    return a.conversation.get(name) === value;
  });
};

/** Every action a conversation matching `sender` can also be answered by. */
const reachableActions = (args: {
  sender: RouteReading;
  others: RouteReading[];
  channelDefault: ActionFields | NoAction;
}): (ActionFields | NoAction)[] => {
  const reachable = args.others.filter((other) => {
    return overlaps(args.sender, other);
  });
  const actions = reachable
    .filter(({ bySender }) => {
      return bySender;
    })
    .map(({ route }) => {
      return actionOf(route);
    });
  const openers = reachable
    .filter(({ bySender }) => {
      return !bySender;
    })
    .sort((a, b) => {
      return compareRoutes(a.route, b.route);
    });
  for (const opener of openers) {
    actions.push(actionOf(opener.route));
    // It always applies here, so nothing less specific opens a conversation.
    if (implies(args.sender, opener)) return actions;
  }
  return [...actions, args.channelDefault];
};

/**
 * Where several people write in one conversation, a route chosen by who sends
 * may not move it to another agent. Read over the channel's active routes and
 * default as a write leaves them: the first action that would, or `null`.
 */
export const senderRouteConflict = (args: {
  definition: ChannelDefinition;
  routes: readonly RouteShape[];
  channelDefault: ActionFields | NoAction;
}): SenderRouteConflict | null => {
  const { definition, channelDefault } = args;
  for (const surface of definition.surfaces) {
    if (surface.audience !== 'many') continue;
    const readings = args.routes
      .filter((route) => {
        return route.surface === null || route.surface === surface.name;
      })
      .map((route) => {
        return readRoute({ definition, route });
      });
    for (const sender of readings) {
      const own = actionOf(sender.route);
      if (!sender.bySender || !runsAgent(own.action)) continue;
      const moved = reachableActions({
        sender,
        others: readings.filter((other) => {
          return other !== sender;
        }),
        channelDefault,
      }).find((other) => {
        return (
          runsAgent(other.action) &&
          (other.action !== own.action || other.agent_id !== own.agent_id)
        );
      });
      if (moved?.action) {
        return {
          surface: surface.name,
          action: moved.action,
          agent_id: moved.agent_id,
        };
      }
    }
  }
  return null;
};
