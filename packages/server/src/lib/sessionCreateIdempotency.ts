import createDebug from 'debug';

import { db } from '../db';
import { openingGroup } from './actorGroupContext';
import { claimIdempotencyKey, idempotencyKeyReused } from './idempotencyClaim';
import { sessionIncludes, type SessionRow } from './sessionAccessor';
import { stableDigest } from './stableDigest';
import type { SystemTags } from './tags';

const log = createDebug('naturali-engine:sessions');

/** A create's key, whose it is, and the digest of what it asked for. */
export type SessionCreateIdempotency = {
  key: string;
  caller: string;
  digest: string;
};

/** Stated only when a group is, so a create without one keeps its digest. */
const groupField = (actorGroupId: string | null | undefined) => {
  return actorGroupId ? { actorGroupId } : {};
};

/**
 * Every field that shapes the session a create writes, each at the value the
 * create stores when it is left out, so a repeat that states a default still
 * names the same request.
 */
export const createSessionRequestDigest = (args: {
  agentId: number;
  name?: string | null;
  tags?: Record<string, string>;
  actorId?: string | null;
  actorGroupId?: string | null;
  credentialGroup: string | null;
  autoGenerate?: boolean;
  toolContext?: Record<string, string> | null;
  inactivityTtlSeconds?: number;
  messageDelaySeconds?: number | null;
  maxContextMessages?: number | null;
  systemTags?: SystemTags;
}): string => {
  return stableDigest({
    agentId: args.agentId,
    name: args.name ?? null,
    tags: args.tags ?? {},
    actorId: args.actorId ?? null,
    ...groupField(openingGroup(args)),
    autoGenerate: args.autoGenerate ?? false,
    toolContext: args.toolContext ?? null,
    inactivityTtlSeconds: args.inactivityTtlSeconds ?? 0,
    messageDelaySeconds: args.messageDelaySeconds ?? null,
    maxContextMessages: args.maxContextMessages ?? null,
    systemTags: args.systemTags ?? {},
  });
};

/** The columns a create writes for its claim; all null when it sent no key. */
export const sessionIdempotencyColumns = (claim?: SessionCreateIdempotency) => {
  return {
    idempotencyKey: claim?.key ?? null,
    idempotencyCaller: claim?.caller ?? null,
    idempotencyDigest: claim?.digest ?? null,
  };
};

/** Whether the session is the one the claim's key opened. */
export const isClaimedBy = (args: {
  session: InstanceType<(typeof db)['Session']>;
  claim: SessionCreateIdempotency | undefined;
}): boolean => {
  const { session, claim } = args;
  return (
    claim !== undefined &&
    session.idempotencyKey === claim.key &&
    session.idempotencyCaller === claim.caller
  );
};

/** A session, and `idempotent` when the key had already opened it. */
export type Claimed<T> = T & { idempotent?: true };

/**
 * The session the caller's key already opened in this project, or `null` when
 * the key is unclaimed. A different request under the key throws
 * `IDEMPOTENCY_KEY_REUSED`.
 */
const findCreatedSession = async (args: {
  projectId: number;
  claim: SessionCreateIdempotency;
}): Promise<SessionRow | null> => {
  const { projectId, claim } = args;
  const session = await db.Session.findOne({
    where: {
      projectId,
      idempotencyCaller: claim.caller,
      idempotencyKey: claim.key,
    },
    include: sessionIncludes(),
  });
  if (!session) return null;
  if (session.idempotencyDigest !== claim.digest) {
    log('findCreatedSession: session=%s key reused', session.publicId);
    throw idempotencyKeyReused({
      idempotencyKey: claim.key,
      claimedBy: 'session',
    });
  }
  return session;
};

/**
 * Runs `create` at most once per key of the caller in the project. The unique
 * index settles a race between two requests carrying one key; the loser
 * replays. A key goes with its session, so a deleted one releases it.
 */
export const claimSessionKey = async <T extends object>(args: {
  projectId: number;
  claim: SessionCreateIdempotency | undefined;
  toReplay: (session: SessionRow) => Promise<T>;
  create: () => Promise<T>;
}): Promise<Claimed<T>> => {
  const { projectId, claim } = args;
  if (!claim) return args.create();
  const claimed = await claimIdempotencyKey({
    replay: () => {
      return findCreatedSession({ projectId, claim });
    },
    create: args.create,
  });
  if ('created' in claimed) return claimed.created;
  return { ...(await args.toReplay(claimed.replayed)), idempotent: true };
};
