---
description: "Choose which agent or text answers a channel's message, by its surface, its conversation or its sender."
---

import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';

# Channel Routes

A channel route answers the messages of a [channel](./channels.md) that match it with an action of its own.

## Overview

A route matches a `surface` and the predicates of `match`. Among the active routes a message matches, the most specific answers; when none does, the channel's `default` answers. An [address](./addresses.md) with its own action is ahead of every route.

> See the [Permissions Reference](../permissions.md) for the IAM action strings for this module.

## Data Model

### Channel route

| Field | Type | Description |
| --- | --- | --- |
| `id` | string | Public identifier prefixed with `chrt_` |
| `channel_id` | string | The channel it routes; fixed once created |
| `surface` | string \| null | The [surface](./channels.md#channel-kind) it matches; null matches every one |
| `match` | object | The predicates that must all hold; `{}` matches every message |
| `priority` | integer | Decides between routes equally specific, the higher first; `0` by default |
| `active` | boolean | Whether it answers messages; `true` by default |
| `action`, `agent_id`, `text`, `repeat`, `language`, `config` | — | What answers; see [Actions](./channels.md#actions) |
| `warnings` | object[] | See [Warnings](./channels.md#warnings) |

## Key Concepts

### Predicates

Every kind matches on these, and each adds the `predicates` [`GET /channel-kinds`](/docs/api/channels/list-channel-kinds) lists:

| Predicate | Value | Holds when |
| --- | --- | --- |
| `address_known` | boolean | The conversation's address exists, or does not |
| `sender_has_identity` | string | The sender's [actor](./actors.md#identities) has an identity of this provider (`google`) |
| `sender_lacks_identity` | string | The sender has none, a stranger included |

A predicate the kind does not match on, or a value it does not take, is `400 UNKNOWN_PREDICATE`; a surface it does not have is `400 UNKNOWN_SURFACE`.

### Which route answers

In order: more predicates in `match`, then a named `surface` over null, then the higher `priority`, then the older route. A second active route with the same `surface` and `match` is `409 ROUTE_CONFLICT`, with `meta.channel_route_id`.

### Routes by sender in a shared conversation

On a surface whose `audience` is `many`, a route that reads the sender never moves the conversation to another agent: one naming an agent other than the one the conversation can also reach is `400 SENDER_ROUTE_AGENT_MISMATCH`, with that `action` and `agent_id` in `meta`. It may answer with `message` or `silence`. Every write that changes what a conversation can reach is checked, the channel's `default` and the removal of a route included.

## Examples

### Greet people the channel does not know

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine create-channel-route \
  --channel-id chan_ABC \
  --surface dm \
  --match '{"address_known": false}' \
  --action agent \
  --agent-id agent_welcome
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
import { NaturaliEngineClient } from '@naturali/engine-sdk';
const naturaliEngine = new NaturaliEngineClient({ baseUrl: 'https://api.example.com', token: 'sk_...' });

const { data, error } = await naturaliEngine.channelRoutes.createChannelRoute({
  body: {
    channel_id: 'chan_ABC',
    surface: 'dm',
    match: { address_known: false },
    action: 'agent',
    agent_id: 'agent_welcome',
  },
});
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST https://api.example.com/api/v1/channel-routes \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{
    "channel_id": "chan_ABC",
    "surface": "dm",
    "match": { "address_known": false },
    "action": "agent",
    "agent_id": "agent_welcome"
  }'
```

</TabItem>
</Tabs>

### List a channel's routes

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine list-channel-routes --channel-id chan_ABC
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
import { NaturaliEngineClient } from '@naturali/engine-sdk';
const naturaliEngine = new NaturaliEngineClient({ baseUrl: 'https://api.example.com', token: 'sk_...' });

const { data, error } = await naturaliEngine.channelRoutes.listChannelRoutes({
  query: { channel_id: 'chan_ABC' },
});
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl "https://api.example.com/api/v1/channel-routes?channel_id=chan_ABC" \
  -H "Authorization: Bearer <token>"
```

</TabItem>
</Tabs>
