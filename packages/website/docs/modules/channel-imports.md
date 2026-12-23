---
description: "Bring a channel another system connected into a project, with its id, credentials, routes, addresses and open conversations."
---

import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';

# Channel Imports

An import writes a [channel](./channels.md) another system connected, under the id it has there.

## Overview

Connecting a channel gives it a new id and registers it with its provider. An import does neither: it stores the id, the credentials and the settings it is given, with the channel's [routes](./channel-routes.md), [addresses](./addresses.md) and open conversations. It calls no provider and starts no turn.

Only an unrestricted credential may import. The module is built in with the channels one; see [Channels configuration](./channels.md#configuration).

> See the [Permissions Reference](../permissions.md) for the IAM action strings for this module.

## Data Model

### Channel import

| Field | Type | Description |
| --- | --- | --- |
| `project_id` | string | The project the channel goes to |
| `kind` | string | One of the kinds the deployment connects |
| `connection` | object | The account as the kind stores it: `routing_key`, `transport`, `config`, `credentials`, `credentials_expire_at` and, for a socket, `resume_state` |
| `default` | object | The channel's default [action](./channels.md#actions) |
| `max_context_messages`, `session_inactivity_ttl_seconds` | integer \| null | The channel's session settings |
| `routes` | object[] | Every route, the oldest first |
| `addresses` | object[] | Each with its `id`, `identifier`, `actor_id`, `actor_bound` and own action |
| `conversations` | object[] | Each with its `address_id`, `thread`, `agent_id`, `session_id`, `actor_id` and `state` |

## Key Concepts

### Stored inactive

[`PUT /channel-imports/{channel_id}`](/docs/api/channel-imports/import-channel) stores the channel with `active: false`, whatever it was. Enable it with [`PATCH /channels/{channel_id}`](/docs/api/channels/update-channel) once the other system has let go of the account.

### Moving a socket without losing a message

A kind that receives on a socket, such as [Discord](./channels.md#discord), is sent what it missed only when it resumes the session it had. Have the other system close its connection without ending the session, send where it stood as `connection.resume_state`, and enable the channel at once: the provider keeps a session it can resume for a few minutes. Discord's is `{ "session_id", "resume_url", "sequence", "bot_user_id" }`, and resumes with the same bot token. The import answers nothing of it.

### Importing again

All of an import is stored or none of it. Until the channel is enabled, the same import leaves the same channel. A different one replaces the channel's settings, routes and conversations; an address it leaves out stays in the project. A route with the same `surface` and `match` keeps its id.

A channel that is active, or has received a message, is `409 CHANNEL_IMPORT_CONFLICT`.

### What it refers to

The agents, actors and sessions exist in the project already. One that does not is `400`, naming it: `AGENT_NOT_FOUND`, `ACTOR_NOT_FOUND` or `SESSION_NOT_FOUND`. A session is with the agent, and of the actor, its conversation names.

- `actor_bound: true` keeps an actor of your own when the address is deleted. With `false` the actor goes with the address.
- A conversation several people share names an actor of its own. One person's names none: it speaks as the address's actor.

An id, an identifier, a session or an actor that something else holds is `409 CHANNEL_IMPORT_CONFLICT`.

### Credentials

They are stored encrypted, and never returned, logged or quoted in an error. They are not checked with the provider: `config` and `credentials` hold the keys the [kind](./channels.md#kinds) stores, for WhatsApp every `config` field and `credentials.access_token`.

An X bot is imported with the keys it has, as no other reads its conversations. Its `routing_key` is the bot's user id, `config` holds `bot_user_id`, `username`, `chat_key_version`, `webhook_id` and `subscription_id`, and `credentials` all four of its fields. `webhook_id` and `subscription_id` are what deleting the channel removes at X: the webhook keeps its URL, whose requests the other system passes on to `/hooks/channels/x/{channel_id}` unchanged.

### Deleting an imported channel

An imported conversation is the channel's from then on: [deleting the channel](/docs/api/channels/delete-channel) deletes its sessions and disconnects the account at the provider.

## Examples

### Import a channel

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine import-channel \
  --channel-id chan_ABC \
  --project-id proj_ABC \
  --kind whatsapp \
  --connection '{"routing_key": "106540352242922", "transport": "webhook", "config": {"phone_number_id": "106540352242922"}, "credentials": {"access_token": "EAAG..."}}' \
  --default '{"action": "agent", "agent_id": "agent_support"}'
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
import { NaturaliEngineClient } from '@naturali/engine-sdk';
const naturaliEngine = new NaturaliEngineClient({ baseUrl: 'https://api.example.com', token: 'sk_...' });

const { data, error } = await naturaliEngine.channelImports.importChannel({
  path: { channel_id: 'chan_ABC' },
  body: {
    project_id: 'proj_ABC',
    kind: 'whatsapp',
    connection: {
      routing_key: '106540352242922',
      transport: 'webhook',
      config: { phone_number_id: '106540352242922' },
      credentials: { access_token: 'EAAG...' },
    },
    default: { action: 'agent', agent_id: 'agent_support' },
  },
});
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X PUT https://api.example.com/api/v1/channel-imports/chan_ABC \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{
    "project_id": "proj_ABC",
    "kind": "whatsapp",
    "connection": {
      "routing_key": "106540352242922",
      "transport": "webhook",
      "config": { "phone_number_id": "106540352242922" },
      "credentials": { "access_token": "EAAG..." }
    },
    "default": { "action": "agent", "agent_id": "agent_support" }
  }'
```

</TabItem>
</Tabs>
