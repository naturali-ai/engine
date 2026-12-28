---
description: "The people and places a project's channels talk to, the actor each speaks as and the action it may have of its own."
---

import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';

# Addresses

An address is a person or a place, such as a group, that a project's [channels](./channels.md) talk to.

## Overview

An address belongs to the project, not to a channel. It names the [actor](./actors.md) its messages are said by, and may hold an action of its own, ahead of every [channel route](./channel-routes.md).

> See the [Permissions Reference](../permissions.md) for the IAM action strings for this module.

## Data Model

### Address

| Field | Type | Description |
| --- | --- | --- |
| `id` | string | Public identifier prefixed with `addr_` |
| `project_id` | string | ID of the owning project |
| `identifier` | string | `<kind>:<place_prefix>:<place>`, unique in the project; fixed once created |
| `kind` | string | The channel kind the identifier names |
| `display_name` | string \| null | The name shown for it |
| `actor_id` | string \| null | The actor its messages are said by |
| `action`, `agent_id`, `text`, `repeat`, `language`, `config` | — | Its own [action](./channels.md#actions); `action: null` leaves the answer to the channel |
| `last_message_at` | string \| null | When it last wrote |
| `warnings` | object[] | See [Warnings](./channels.md#warnings) |

## Key Concepts

### Find or create

[`POST /addresses`](/docs/api/addresses/create-address) answers `201` with a new address, or `200` with the one the project already has for the `identifier`, unchanged. An identifier the kind has no surface for is `400 VALIDATION_FAILED`.

### The actor an address speaks as

Bind an actor of your own to give the person the memories and identities it holds. An actor created for another address or conversation is `409 ACTOR_MINTED_FOR_ADDRESS`. Without one, an actor is created at the first message and deleted with the address.

Changing `actor_id` erases what the address said as the previous actor: its conversations, their sessions and the messages stored from the provider. An actor created for the address is deleted with everything of it, its cases and memories included; an actor of your own keeps its own.

A person signed in to your application binds their own address by [sending a code from it](./actor-auth.md#linking-a-channel-address), and chooses whether the cases and memories of the actor created for it [move to theirs](./actor-auth.md#what-happens-to-what-the-chat-holds). Only that brings them: [`PATCH /addresses/{address_id}`](/docs/api/addresses/update-address) always erases them. `actor_id: null` releases one, and so does its person [from the chat](./actor-auth.md#unlinking-from-the-chat).

### Deleting an address

[`DELETE /addresses/{address_id}`](/docs/api/addresses/delete-address) deletes its conversations with their sessions, the messages stored from the provider and an actor created for it. An actor of your own stays. [Deleting an actor](./actors.md#deleting-an-actor) deletes its addresses.

### When the data is deleted

Changing `actor_id` or deleting an address answers once its conversations have ended: no later message continues one. The sessions, their turn documents and the actor created for the address are deleted right after the answer, by a queue that repeats a failed deletion until it ends, so a read in the first moments may still find one. [`GET /orchestrations/queue/stats`](/docs/api/orchestrations/get-queue-stats) shows what is left under `channel_erasures`.

An actor that was given an address again before its deletion is kept.

## Examples

### Bind a person to their actor

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine create-address \
  --project-id proj_ABC \
  --identifier whatsapp:dm:5511999999999 \
  --actor-id actor_ABC
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
import { NaturaliEngineClient } from '@naturali/engine-sdk';
const naturaliEngine = new NaturaliEngineClient({ baseUrl: 'https://api.example.com', token: 'sk_...' });

const { data, error } = await naturaliEngine.addresses.createAddress({
  body: {
    project_id: 'proj_ABC',
    identifier: 'whatsapp:dm:5511999999999',
    actor_id: 'actor_ABC',
  },
});
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST https://api.example.com/api/v1/addresses \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{
    "project_id": "proj_ABC",
    "identifier": "whatsapp:dm:5511999999999",
    "actor_id": "actor_ABC"
  }'
```

</TabItem>
</Tabs>

### List an actor's addresses

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine list-addresses --project-id proj_ABC --actor-id actor_ABC
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
import { NaturaliEngineClient } from '@naturali/engine-sdk';
const naturaliEngine = new NaturaliEngineClient({ baseUrl: 'https://api.example.com', token: 'sk_...' });

const { data, error } = await naturaliEngine.addresses.listAddresses({
  query: { project_id: 'proj_ABC', actor_id: 'actor_ABC' },
});
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl "https://api.example.com/api/v1/addresses?project_id=proj_ABC&actor_id=actor_ABC" \
  -H "Authorization: Bearer <token>"
```

</TabItem>
</Tabs>
