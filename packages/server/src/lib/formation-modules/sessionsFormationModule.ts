import { db } from '../../db';
import { DomainError, notFound } from '../../errors';
import { actorGroupOf } from '../actorGroupCaps';
import { assertEnumField } from '../enumField';
import { lookupAgentInternalId } from '../formationLookups';
import {
  toNullableString,
  toOptionalString,
} from '../resource-inputs/normalizers';
import { readMaxContextMessages } from '../sessionContextWindow';
import { createSession } from '../sessionCreate';
import {
  deleteSession,
  findSessionAccess,
  getSession,
  SESSION_STATUSES,
  updateSession,
} from '../sessions';
import { toStoredToolContext } from '../toolContext';
import { defineFormationModule } from './defineFormationModule';
import { pushStringBagValueErrors } from './formationSpecLoader';
import { pushWriteCheckErrors } from './formationWriteCheck';

const getSessionAgentInternalId = async (
  sessionPublicId: string
): Promise<number> => {
  const session = await db.Session.findOne({
    where: { publicId: sessionPublicId },
  });
  if (!session?.agentId) {
    throw notFound({ noun: 'Session', id: sessionPublicId });
  }
  return session.agentId;
};

/**
 * The group caps the session's turns, so a changed one is never ignored. One
 * left undeclared is the group its opener acted in, and stays.
 */
const assertSameActorGroup = async (args: {
  sessionId: string;
  declared: string | null;
}): Promise<void> => {
  if (args.declared === null) return;
  const session = await db.Session.findOne({
    where: { publicId: args.sessionId },
    attributes: ['actorGroupPublicId'],
  });
  const stored = session?.actorGroupPublicId ?? null;
  if (args.declared === stored) return;
  throw new DomainError(
    'VALIDATION_FAILED',
    `actor_group_id is immutable: session '${args.sessionId}' acts in ${stored ?? 'no actor group'}.`,
    { field: 'actor_group_id' }
  );
};

/** A template declares the whole session, so an undeclared window is null. */
const maxContextMessagesOf = (
  properties: Record<string, unknown>
): number | null => {
  const value = properties.max_context_messages;
  return (
    readMaxContextMessages(typeof value === 'number' ? value : null) ?? null
  );
};

export const sessionsFormationModule = defineFormationModule({
  resourceType: 'session',
  authorization: {
    srnResourceType: 'session',
    parent: {
      type: 'agent',
      declared: (properties) => {
        return toOptionalString(properties.agent_id);
      },
      stored: async (id) => {
        const session = await db.Session.findOne({
          where: { publicId: id },
          attributes: ['agentPublicId'],
        });
        return session?.agentPublicId ?? null;
      },
    },
    create: 'agents:CreateSession',
    update: 'agents:UpdateSession',
    delete: 'agents:DeleteSession',
  },

  actorOwned: {
    namesActor: true,
    ownerOf: async ({ id }) => {
      return (await findSessionAccess({ sessionId: id }))?.actorPublicId;
    },
  },

  extraChecks: (args) => {
    pushStringBagValueErrors({ ...args, field: 'tool_context' });
    pushWriteCheckErrors({
      ...args,
      fields: ['status'],
      check: () => {
        assertEnumField({
          field: 'status',
          value: toOptionalString(args.properties.status),
          allowed: SESSION_STATUSES,
        });
      },
    });
  },

  create: async ({ properties, projectId, actor }) => {
    const agentId = await lookupAgentInternalId({
      publicId: properties.agent_id as string,
      projectId,
      reach: 'project',
    });

    return createSession({
      projectId,
      agentId,
      name: toNullableString(properties.name),
      actorId: toNullableString(properties.actor_id),
      actorGroupId: toNullableString(properties.actor_group_id),
      credentialGroup: actorGroupOf(actor.terms.caps)?.group ?? null,
      autoGenerate:
        typeof properties.auto_generate === 'boolean'
          ? properties.auto_generate
          : undefined,
      inactivityTtlSeconds:
        typeof properties.inactivity_ttl_seconds === 'number'
          ? properties.inactivity_ttl_seconds
          : undefined,
      maxContextMessages: maxContextMessagesOf(properties),
      toolContext: toStoredToolContext(properties.tool_context),
    });
  },

  update: async ({ properties, physicalResourceId }) => {
    const agentId = await getSessionAgentInternalId(physicalResourceId);
    await assertSameActorGroup({
      sessionId: physicalResourceId,
      declared: toNullableString(properties.actor_group_id) ?? null,
    });

    await updateSession({
      agentId,
      sessionId: physicalResourceId,
      name: toNullableString(properties.name),
      status: toOptionalString(properties.status) ?? undefined,
      autoGenerate:
        typeof properties.auto_generate === 'boolean'
          ? properties.auto_generate
          : undefined,
      maxContextMessages: maxContextMessagesOf(properties),
      toolContext: toStoredToolContext(properties.tool_context),
    });
  },

  remove: async ({ physicalResourceId }) => {
    const agentId = await getSessionAgentInternalId(physicalResourceId);
    await deleteSession({ agentId, sessionId: physicalResourceId });
  },

  // `getSession` already returns the snake_case read contract, so the formation
  // view is a selection of it rather than a second transcription.
  fetch: async ({ physicalResourceId }) => {
    const agentId = await getSessionAgentInternalId(physicalResourceId);
    return getSession({ agentId, sessionId: physicalResourceId });
  },

  // `getSession` never returns the bag, so a live-read diff can never confirm
  // it matches the template: without this, `plan-formation` compares the
  // declared value against a key that is always absent and reports `update`
  // forever, and applying it a second time would silently keep the first
  // apply's raw value in `lastAppliedProperties` to make that diff agree.
  writeOnlyProperties: ['tool_context'],
});
