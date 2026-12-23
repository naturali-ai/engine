import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const actionsOf = (args: { module: string; names: string[] }) => {
  return args.names.map((name) => {
    return { action: `${args.module}:${name}` };
  });
};

/** What a deployment that serves channels of its own registers for them. */
const IAM = {
  types: [
    { type: 'channel', parents: ['project'], cardinality: 'collection' },
    { type: 'channel_route', parents: ['channel'], cardinality: 'collection' },
    { type: 'channel_kind', parents: [null], cardinality: 'collection' },
    { type: 'address', parents: ['project'], cardinality: 'collection' },
  ],
  modules: [
    {
      module: 'addresses',
      resource_types: ['address'],
      actions: actionsOf({
        module: 'addresses',
        names: [
          'ListAddresses',
          'GetAddress',
          'SetAddress',
          'DeleteAddress',
          'ListAddressConversations',
        ],
      }),
    },
    {
      module: 'channel-kinds',
      resource_types: ['channel_kind'],
      actions: actionsOf({
        module: 'channel-kinds',
        names: ['ListChannelKinds'],
      }),
    },
    {
      module: 'channel-routes',
      resource_types: ['channel_route'],
      actions: actionsOf({
        module: 'channel-routes',
        names: [
          'ListChannelRoutes',
          'CreateChannelRoute',
          'GetChannelRoute',
          'ReplaceChannelRoute',
          'DeleteChannelRoute',
          'ListProjectChannelRoutes',
        ],
      }),
    },
    {
      module: 'channels',
      resource_types: ['channel', 'session'],
      actions: [
        ...actionsOf({
          module: 'channels',
          names: [
            'ListChannels',
            'CreateChannel',
            'CreateWhatsappSignupLink',
            'CompleteWhatsappSignup',
            'GetChannel',
            'UpdateChannel',
            'DeleteChannel',
            'OpenChannelConversation',
            'ListChannelConversations',
          ],
        }).map((entry) => {
          return { ...entry, resource_types: ['channel'] };
        }),
        ...actionsOf({
          module: 'channels',
          names: [
            'GetChannelConversation',
            'DeleteChannelConversation',
            'ListChannelConversationMessages',
          ],
        }).map((entry) => {
          return { ...entry, resource_types: ['session'] };
        }),
      ],
    },
  ],
  events: [
    {
      resource_type: 'session',
      read_action: 'channels:GetChannelConversation',
      events: [
        {
          event: 'conversations.started',
          description: 'A dialogue opened.',
        },
      ],
    },
    {
      resource_type: 'session',
      read_action: 'channels:ListChannelConversationMessages',
      events: [
        { event: 'messages.received', description: 'A message arrived.' },
      ],
    },
    {
      resource_type: 'channel',
      read_action: 'channels:GetChannel',
      events: [
        {
          event: 'messages.delivery_failed',
          description: 'A message never reached the contact.',
        },
      ],
    },
  ],
};

const FORMATION = {
  resource_types: [
    {
      name: 'channel',
      description: 'A messaging channel connecting an agent to a transport.',
      handler: {
        url: 'https://example.com/formation-resources',
        secret_env: 'CHANNEL_HANDLER_SECRET',
        timeout_seconds: 30,
      },
      capabilities: ['validate', 'read'],
      write_only_properties: ['access_token', 'bot_token'],
      writer: {
        resource_type: 'channel',
        create: 'channels:CreateChannel',
        update: 'channels:UpdateChannel',
        delete: 'channels:DeleteChannel',
        carries: [
          {
            property: 'default.agent_id',
            action: 'agents:CreateAgentGeneration',
            resource_type: 'agent',
          },
        ],
      },
      schema: {
        type: 'object',
        properties: {
          default: { type: 'object' },
          access_token: { type: 'string' },
          bot_token: { type: 'string' },
        },
        required: ['default'],
      },
    },
  ],
};

/** The environment that boots a server with those registrations. */
export const writeChannelRegistrations = (): Record<string, string> => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'channel-registrations-'));
  const write = (args: { name: string; value: object }): string => {
    const file = path.join(dir, args.name);
    fs.writeFileSync(file, JSON.stringify(args.value));
    return file;
  };
  return {
    IAM_REGISTRATIONS_CONFIG: write({ name: 'iam.json', value: IAM }),
    FORMATION_RESOURCE_TYPES_CONFIG: write({
      name: 'formation.json',
      value: FORMATION,
    }),
    CHANNEL_HANDLER_SECRET: 'channel-handler-secret',
  };
};
