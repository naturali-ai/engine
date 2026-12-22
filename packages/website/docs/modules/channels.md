---
description: "Connect a messaging account to an agent, so the people who write to it are answered."
---

import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';

# Channels

A channel is one messaging account whose incoming messages are answered by an [agent](./agents.md) or a fixed text.

## Overview

A channel's `kind` is the messaging product it connects to; [`GET /channel-kinds`](/docs/api/channels/list-channel-kinds) lists the ones the deployment connects. This version connects none: the list is empty, and creating a channel is `400 UNKNOWN_CHANNEL_KIND`.

Each message is answered by one action: the [address](./addresses.md)'s own, else the most specific [channel route](./channel-routes.md), else the channel's `default`.

> See the [Permissions Reference](../permissions.md) for the IAM action strings for this module.

## Data Model

### Channel

| Field | Type | Description |
| --- | --- | --- |
| `id` | string | Public identifier prefixed with `chan_` |
| `project_id` | string | ID of the owning project |
| `kind` | string | One of the kinds [`GET /channel-kinds`](/docs/api/channels/list-channel-kinds) lists; fixed once created |
| `active` | boolean | Whether it answers messages; `true` by default |
| `config` | object | The fields the kind connects with, none of them secret |
| `credentials` | object | The secrets the kind connects with. Write-only: no response returns them |
| `has_credential` | boolean | Whether credentials are stored |
| `credentials_expire_at` | string \| null | When the provider stops accepting the credentials, if it says |
| `default` | object | The [action](#actions) of a message no address and no route decides. An update replaces it whole |
| `default.on_error_text` | string \| null | Sent when a turn fails, in place of the neutral line |
| `max_context_messages` | integer \| null | Messages of history each turn reads; the session default when null |
| `session_inactivity_ttl_seconds` | integer \| null | How long a conversation's session stays open without a message; null keeps it open |
| `system_tags` | object | Pairs only the platform writes; see [System tags](./iam.md#system-tags) |
| `warnings` | object[] | `{ code, message }`: what is stored but does not work as written; see [Warnings](#warnings) |

### Channel kind

| Field | Type | Description |
| --- | --- | --- |
| `kind`, `title` | string | Its name in `kind`, and its display name |
| `surfaces` | object[] | The conversations it has: `name`, `title`, `place_prefix`, and `audience`, `one` when the address is a person and `many` when it is a place several people write in |
| `predicates` | object[] | What a route's `match` may name: `name`, `type` (`boolean`, `string`) and `reads` (`conversation`, `sender`) |
| `config_keys` | object[] | What an action's `config` may hold: `namespace`, `name`, `schema` (JSON Schema) and the `actions` that read it |

## Key Concepts

### Start from one agent per channel

Create an agent for the channel, with `run_as: agent` and the `policy_ids` its tools need, and name it in `default`. A channel has no caller whose permissions the agent could use, so what a person writing to it can reach is what that agent's own policies allow. A channel with a wider or narrower reach gets an agent of its own.

### Actions

A channel's `default`, a [channel route](./channel-routes.md) and an [address](./addresses.md) hold the same fields:

| Field | Read by | Description |
| --- | --- | --- |
| `action` | — | `agent`, `oneshot`, `message` or `silence` |
| `agent_id` | `agent`, `oneshot` | The agent that answers; required |
| `text` | `message` | What is sent; required |
| `repeat` | `message` | `every` message (default), `once`, or `{ "after_seconds": n }` per address |
| `language` | any | The language the agent is asked to answer in |
| `config` | per key | The `config_keys` of the kind, each under its `namespace`; another key or value is `400 UNKNOWN_CONFIG_KEY` |

- `agent` is a dialogue: each address keeps a [session](./sessions.md) with the agent.
- `oneshot` runs the agent once per message and keeps nothing.
- `silence` answers nothing.

### What a channel may do

A channel carries no `policy_ids`. Its [grant](./iam.md#grant-and-caps) is derived: `agents:CreateAgentGeneration` on the agents its `default`, its active routes and the project's addresses of its `kind` name, read at each start. An agent it stops naming is refused from the next message on. The agent then acts under its own [execution identity](./agents.md#execution-identity).

Writing an agent into a channel, a route or an address requires holding `agents:CreateAgentGeneration` on it, else `403 ACTION_NOT_HELD` ([the writer rule](./iam.md#the-writer-rule)).

### Warnings

| `code` | Meaning |
| --- | --- |
| `agent_without_tools` | The agent has tools and `run_as: caller`: it answers, without them. Set its `run_as` to `agent` |
| `unreachable_surface` | The channel's `config` delivers no message of the route's `surface` |

A warning never refuses the write.

### One account, one channel

A provider account connects one channel of the deployment, in any project: a second is `409 CHANNEL_ALREADY_CONNECTED`.

### How many may be active

A [`channels` quota](./quotas.md#channel-enforcement) caps the active channels of a project or an organization. Creating a channel or enabling a disabled one past it is `429 QUOTA_EXCEEDED`, or the refusal the deployment registers, before the provider is asked for anything. A channel created with `active: false` takes no slot until it is enabled.

### In a formation

A `channel` [formation resource](./formations.md#resource-declaration) takes the fields [`POST /channels`](/docs/api/channels/create-channel) does, except `project_id`. `kind` is fixed once deployed, and `credentials` is write-only: masked on every read, and sent to the provider again when the channel is updated. A template that leaves `active` out keeps a disabled channel disabled.

### Events

| Event | When |
| --- | --- |
| `channels.message_received` | The channel accepted a message, before anything answers it |
| `channels.delivery_failed` | An answer was resent until the channel gave up |
| `sessions.created` | A new dialogue opened: its session names the channel and the address in `system_tags.channel` and `system_tags.address` |

A channel event's `data` is the channel as [`GET /channels/{channel_id}`](/docs/api/channels/get-channel) answers it, plus `surface`, `address_id`, `session_id` and the provider's `message_id`; a failed delivery adds `attempts` and `error`. A subscriber needs `channels:GetChannel` on the channel. The event holds no text of the message: reading that takes the permission on its [session](./sessions.md).

### Deleting a channel

[`DELETE /channels/{channel_id}`](/docs/api/channels/delete-channel) disconnects it at the provider and deletes its routes, its conversations with their sessions, the actors created for them and the messages stored from the provider. Addresses stay: they belong to the project.

## Configuration

| Environment Variable | Required | Description |
| --- | --- | --- |
| `NATURALI_ENGINE_CHANNELS_ENABLED` | No | `true` builds in channels, channel routes and addresses. Unset or `false`, their endpoints, MCP tools, actions, resource types, formation type and events are absent, and the deployment may [register](./iam.md#deployment-registered-actions) modules of its own under those names. Any other value fails the boot |

## Examples

### List the kinds

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine list-channel-kinds
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
import { NaturaliEngineClient } from '@naturali/engine-sdk';
const naturaliEngine = new NaturaliEngineClient({ baseUrl: 'https://api.example.com', token: 'sk_...' });

const { data, error } = await naturaliEngine.channels.listChannelKinds();
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl "https://api.example.com/api/v1/channel-kinds" \
  -H "Authorization: Bearer <token>"
```

</TabItem>
</Tabs>

### Create a channel

`agent_support` has `run_as: agent`. `config` and `credentials` are the kind's own.

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine create-channel \
  --project-id proj_ABC \
  --kind whatsapp \
  --credentials '{"...": "..."}' \
  --default '{"action": "agent", "agent_id": "agent_support"}'
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
import { NaturaliEngineClient } from '@naturali/engine-sdk';
const naturaliEngine = new NaturaliEngineClient({ baseUrl: 'https://api.example.com', token: 'sk_...' });

const { data, error } = await naturaliEngine.channels.createChannel({
  body: {
    project_id: 'proj_ABC',
    kind: 'whatsapp',
    credentials: { '...': '...' },
    default: { action: 'agent', agent_id: 'agent_support' },
  },
});
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST https://api.example.com/api/v1/channels \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{
    "project_id": "proj_ABC",
    "kind": "whatsapp",
    "credentials": { "...": "..." },
    "default": { "action": "agent", "agent_id": "agent_support" }
  }'
```

</TabItem>
</Tabs>

### Get a channel

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine get-channel --channel-id chan_ABC
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
import { NaturaliEngineClient } from '@naturali/engine-sdk';
const naturaliEngine = new NaturaliEngineClient({ baseUrl: 'https://api.example.com', token: 'sk_...' });

const { data, error } = await naturaliEngine.channels.getChannel({
  path: { channel_id: 'chan_ABC' },
});
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl "https://api.example.com/api/v1/channels/chan_ABC" \
  -H "Authorization: Bearer <token>"
```

</TabItem>
</Tabs>
