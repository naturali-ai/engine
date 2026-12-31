import { type ActionBody, parseAction } from '../channelActions';
import { parseRefusalTexts } from '../channelFailure';
import { channelDefinition } from '../channelRegistry';
import {
  type ChannelDefaultBody,
  createChannel,
  deleteChannel,
  getChannel,
  updateChannel,
} from '../channels';
import {
  toNullableNumber,
  toOptionalString,
} from '../resource-inputs/normalizers';
import { defineFormationModule } from './defineFormationModule';
import { isObjectRecord } from './formationSpecLoader';
import { pushWriteCheckErrors } from './formationWriteCheck';

const toRecord = (value: unknown): Record<string, unknown> | undefined => {
  return isObjectRecord(value) ? value : undefined;
};

const settingsOf = (properties: Record<string, unknown>) => {
  return {
    config: toRecord(properties.config),
    credentials: toRecord(properties.credentials),
    active:
      typeof properties.active === 'boolean' ? properties.active : undefined,
    maxContextMessages: toNullableNumber(properties.max_context_messages),
    sessionInactivityTtlSeconds: toNullableNumber(
      properties.session_inactivity_ttl_seconds
    ),
  };
};

export const channelsFormationModule = defineFormationModule({
  resourceType: 'channel',
  authorization: {
    srnResourceType: 'channel',
    create: 'channels:CreateChannel',
    update: 'channels:UpdateChannel',
    delete: 'channels:DeleteChannel',
  },

  extraChecks: (args) => {
    const { kind, default: action } = args.properties;
    if (typeof kind !== 'string') return;
    const { length } = args.errors;
    pushWriteCheckErrors({
      ...args,
      fields: ['kind'],
      check: () => {
        channelDefinition(kind);
      },
    });
    if (args.errors.length > length || !isObjectRecord(action)) return;
    pushWriteCheckErrors({
      ...args,
      fields: ['default'],
      check: () => {
        parseAction({
          definition: channelDefinition(kind),
          body: action as ActionBody,
        });
        parseRefusalTexts(action.refusal_texts);
      },
    });
  },

  create: ({ properties, projectId, actor }) => {
    return createChannel({
      ...settingsOf(properties),
      projectId,
      kind: properties.kind as string,
      default: properties.default as ChannelDefaultBody,
      writer: actor,
    });
  },

  update: async ({ properties, physicalResourceId, actor }) => {
    await updateChannel({
      ...settingsOf(properties),
      id: physicalResourceId,
      kind: toOptionalString(properties.kind),
      default: properties.default as ChannelDefaultBody | undefined,
      writer: actor,
    });
  },

  remove: ({ physicalResourceId }) => {
    return deleteChannel({ id: physicalResourceId });
  },

  fetch: ({ physicalResourceId }) => {
    return getChannel({ id: physicalResourceId });
  },

  writeOnlyProperties: ['credentials'],

  // A kind answers what it learned of the account beside what was declared.
  extendedProperties: ['config'],
});
