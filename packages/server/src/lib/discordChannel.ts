import type { ChannelDefinition } from './channelDefinition';
import {
  discordConfigKeys,
  discordSurfaces,
  handleDiscordMessage,
} from './discordAnswers';
import { discordConnection } from './discordConnection';
import { holdGateway } from './discordGateway';
import { parseDiscordMessage } from './discordMessages';
import { lastCharacters } from './maskedContact';

/** Discord's 2000 characters, less the mention an answer may start with. */
const TEXT_LIMIT = 1975;

/**
 * Discord, whose messages arrive on the gateway: a person's direct messages,
 * and the threads a mention of the bot opens in a server.
 */
export const discordChannel: ChannelDefinition = {
  kind: 'discord',
  title: 'Discord',
  textLimit: TEXT_LIMIT,
  formatting: 'markdown',
  surfaces: discordSurfaces,
  predicates: [
    {
      name: 'guild_id',
      reads: 'conversation',
      type: 'string',
      evaluate: ({ value, facts }) => {
        return facts.attributes.guild_id === value;
      },
    },
  ],
  configKeys: discordConfigKeys,
  transports: [{ type: 'socket', run: holdGateway }],
  parse: parseDiscordMessage,
  handle: handleDiscordMessage,
  composeUrl: null,
  maskContact: lastCharacters,
  connection: discordConnection,
};
