import createDebug from 'debug';

import { createGeneration, type CreateGenerationArgs } from './agentGeneration';
import type { QueuedNotice } from './agentNotice';
import { agentReferences } from './resourceReferences';
import { sendSessionNotice } from './sessionNotice';
import type { PinnedToolContext } from './toolContext';
import type { WorkAuthority } from './workAuthority';

const log = createDebug('naturali-engine:agent-continuation');

type AgentContinuation = {
  agentPublicId: string;
  projectInternalId: number;
  sessionPublicId: string | null;
  initiatorGenerationId: string | null;
  notice: QueuedNotice;
  authority: WorkAuthority | null;
  toolContext?: PinnedToolContext;
  /** Appends the message once, when the continuation may be repeated. */
  messageKey?: string;
  onRecorded?: CreateGenerationArgs['onRecorded'];
};

/** Takes over a session's continuation, or answers `false` to leave it. */
type SessionContinuationTaker = (
  args: AgentContinuation & { sessionPublicId: string }
) => Promise<boolean>;

const takers: SessionContinuationTaker[] = [];

/** Adds a module whose sessions run their turns in an order of its own. */
export const registerSessionContinuationTaker = (
  taker: SessionContinuationTaker
): void => {
  takers.push(taker);
};

const isTaken = async (
  args: Parameters<SessionContinuationTaker>[0]
): Promise<boolean> => {
  for (const take of takers) {
    if (await take(args)) return true;
  }
  return false;
};

/**
 * Feeds `notice` back to an agent whose generation left work pending (an
 * approval, a sub-agent it stopped waiting for), as a turn that continues it:
 *
 * - **Session-backed**: the message is appended to the session's thread as
 *   the engine's notice (`sendSessionNotice`), never a participant's words, so
 *   the turn sees the whole conversation; one a module takes over runs in that
 *   module's order.
 * - **Standalone**: a new generation over the notice's text alone, which
 *   holds no earlier call for an outcome to answer.
 *
 * Either way `initiatorGenerationId` declares the chain, so the turn joins the
 * same bounded chain as the generation it continues.
 */
export const fireAgentContinuation = async (
  args: AgentContinuation
): Promise<void> => {
  const { sessionPublicId } = args;
  if (sessionPublicId) {
    if (await isTaken({ ...args, sessionPublicId })) return;
    const agent = await agentReferences.find({
      id: args.agentPublicId,
      projectId: args.projectInternalId,
      reach: 'project',
    });
    if (!agent) return;
    log(
      'fireAgentContinuation: session=%s initiator=%s',
      sessionPublicId,
      args.initiatorGenerationId
    );
    await sendSessionNotice({
      agentId: agent.id as number,
      sessionId: sessionPublicId,
      notice: args.notice,
      authority: args.authority,
      toolContext: args.toolContext,
      initiatorGenerationId: args.initiatorGenerationId,
      idempotencyKey: args.messageKey,
      onRecorded: args.onRecorded,
      channelTurn: args.authority?.principal.type === 'channel',
    });
    return;
  }

  log(
    'fireAgentContinuation: standalone initiator=%s',
    args.initiatorGenerationId
  );
  await createGeneration({
    agentId: args.agentPublicId,
    projectIds: [args.projectInternalId],
    initiatorGenerationId: args.initiatorGenerationId,
    messages: [{ role: 'user', content: args.notice.text }],
    // The chain's authority, which the continuation's generation stores, so a
    // further continuation in the same chain runs under it in turn.
    authority: args.authority,
    toolContext: args.toolContext,
    onRecorded: args.onRecorded,
  });
};
