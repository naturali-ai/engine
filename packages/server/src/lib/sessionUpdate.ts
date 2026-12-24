import { db } from '../db';
import { notFound } from '../errors';
import { assertEnumField } from './enumField';
import { sessions } from './sessionAccessor';
import { emitSessionEvent } from './sessionEvents';
import { mapSession } from './sessionMapper';
import { abortSessionGeneration } from './sessionOperations';
import { SESSION_STATUSES } from './sessions';
import { cancelDelayedTurn } from './sessionTurnQueue';
import {
  type OperatorSystemTags,
  operatorSystemTagsUpdate,
} from './systemTags';
import { acceptStoredToolContextUpdate } from './toolContextCarrier';

/** The plain optional-field assignments {@link updateSession} applies verbatim. */
const applySessionFieldUpdates = (args: {
  session: InstanceType<(typeof db)['Session']>;
  name?: string | null;
  status?: string;
  autoGenerate?: boolean;
  inactivityTtlSeconds?: number;
  messageDelaySeconds?: number | null;
  maxContextMessages?: number | null;
}): void => {
  const { session } = args;
  if (args.name !== undefined) session.name = args.name;
  if (args.status !== undefined) session.status = args.status;
  if (args.autoGenerate !== undefined) session.autoGenerate = args.autoGenerate;
  if (args.inactivityTtlSeconds !== undefined) {
    session.inactivityTtlSeconds = args.inactivityTtlSeconds;
  }
  if (args.messageDelaySeconds !== undefined) {
    session.messageDelaySeconds = args.messageDelaySeconds;
  }
  if (args.maxContextMessages !== undefined) {
    session.maxContextMessages = args.maxContextMessages;
  }
};

export const updateSession = async (args: {
  agentId: number;
  sessionId: string;
  name?: string | null;
  status?: string;
  autoGenerate?: boolean;
  toolContext?: Record<string, string> | null;
  inactivityTtlSeconds?: number;
  messageDelaySeconds?: number | null;
  maxContextMessages?: number | null;
  operatorSystemTags?: OperatorSystemTags;
}) => {
  assertEnumField({
    field: 'status',
    value: args.status,
    allowed: SESSION_STATUSES,
  });

  const toolContext = await acceptStoredToolContextUpdate({
    toolContext: args.toolContext,
    secretRefs: 'verbatim',
  });

  const session = await db.Session.findOne({
    where: { publicId: args.sessionId, agentId: args.agentId },
  });

  if (!session) {
    throw notFound({ noun: 'Session', id: args.sessionId });
  }

  const closesSession = args.status === 'closed' || args.status === 'expired';

  applySessionFieldUpdates({ session, ...args });

  if (toolContext !== undefined) {
    session.toolContext = toolContext;
  }
  session.set(
    operatorSystemTagsUpdate({
      current: session.systemTags,
      incoming: args.operatorSystemTags,
    })
  );

  // A closed or expired session can never dispatch another tool call, so
  // keeping the bag would only park a credential at rest; last writer wins
  // over whatever this same request just set above.
  if (closesSession) {
    session.toolContext = null;
  }

  await db.sequelize.transaction(async (transaction) => {
    await session.save({ transaction });
    await emitSessionEvent({
      type: 'sessions.updated',
      session,
      transaction,
    });
  });

  // A closed session answers nothing more: its delayed turn is dropped and its
  // model call in flight aborted.
  if (closesSession) {
    await cancelDelayedTurn({ sessionId: args.sessionId });
    abortSessionGeneration(`${args.agentId}#${args.sessionId}`);
  }

  return mapSession(await sessions.reload(session));
};
