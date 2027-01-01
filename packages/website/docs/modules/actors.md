---
description: 'The Actors module represents people, bots, and external participants within a naturali engine project, correlating them with external systems via external_id.'
---

import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';

# Actors

Actors are people, bots, or other participants within a project. A common use is external contacts such as WhatsApp numbers, with `external_id` holding the phone number.

## Overview

An Actor belongs to a project and has a display name, an optional `external_id`, and optional links to an [Agent](./agents.md) or [Chat](./chats.md). Actors are identified by a public `id` prefixed with `actor_`. The internal database primary key is never returned.

> See the [Permissions Reference](../permissions.md) for the IAM action strings for this module.

## Related Tutorials

- [Cap Spend Per End User - Step 4 (Create an actor per end user)](/docs/tutorials/cap-spend-per-end-user#step-4--create-an-actor-per-end-user)
- [Cap Spend Per End User - Step 5 (Run a turn through a session bound to the actor)](/docs/tutorials/cap-spend-per-end-user#step-5--run-a-turn-through-a-session-bound-to-the-actor)
- [Route Work with a Decider - Step 3 (Tag two customers)](/docs/tutorials/route-work-with-a-decider#step-3--tag-two-customers)

## Data Model

| Field          | Type           | Required | Description                                                                                                                  |
| -------------- | -------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `id`           | string         | —        | Public identifier prefixed with `actor_`                                                                                     |
| `project_id`   | string         | —        | Public ID of the owning project (`proj_` prefix)                                                                             |
| `name`         | string         | Yes      | Display name of the actor                                                                                                    |
| `external_id`  | string         | No       | External identifier (e.g. WhatsApp phone number, `x:<account id>` for a sign-in). Unique per project; `null` is never unique |
| `instructions` | string \| null | No       | Persona-specific instructions composed into the effective system prompt for generate calls                                   |
| `agent_id`     | string \| null | No       | Public ID of the linked [Agent](./agents.md) (`agent_` prefix). Mutually exclusive with `chat_id`                            |
| `chat_id`      | string \| null | No       | Public ID of the linked [Chat](./chats.md) (`chat_` prefix). Mutually exclusive with `agent_id`                              |
| `owner_actor_id` | string \| null | No | Public ID of the actor of the same project that [owns](#owners) this one |
| `identities`   | string[]       | —        | The actor's sign-in [identities](#identities), oldest first; `external_id` is one of them                                    |
| `tags`         | object         | No       | Key-value string pairs used for ABAC conditions (see [Tags](#tags))                                                          |
| `system_tags` | object | No | Keys only the platform and an unrestricted credential write; the operator's keys are accepted on create and update — see [IAM — System tags](iam.md#system-tags) |
| `created_at`   | string         | —        | ISO 8601 creation timestamp                                                                                                  |
| `updated_at`   | string         | —        | ISO 8601 last-updated timestamp                                                                                              |

## Key Concepts

### external_id and Idempotent Creation

`external_id` correlates an Actor with an external record (WhatsApp number, CRM contact ID). Unique per project at the database level; the same value may recur across projects. `null`/absent is never a duplicate (PostgreSQL NULL semantics).

:::warning[Choose this value knowing it egresses]

Whenever a generation runs in a [session](./sessions.md) bound to this actor, `external_id` is auto-populated into `tool_context` and sent as the `X-Naturali-Engine-Context-actor_external_id` header to **every** `http` and `mcp` tool the agent calls, including endpoints you do not control.

With third-party endpoints in the tool set, prefer an opaque internal identifier and correlate on your side. See [Tool Context](../advanced/tool-context.md#security).

:::

With `external_id`, [`POST /actors`](/docs/api/actors/create-actor) is **find-or-create** through [identities](#identities):

- No actor of the project holds `external_id` as an identity: created with it as its first identity, `201 Created`.
- One does: that actor is returned as-is with `200 OK`; other request fields (name, instructions, etc.) are not applied. A [request serving another actor](#work-an-actors-turn-starts) is refused instead.

[`PATCH /actors/{actor_id}`](/docs/api/actors/update-actor) with an `external_id` links it as an identity too; one another actor holds is `409 IDENTITY_ALREADY_LINKED`.

This makes creation safe to repeat from event-driven pipelines (e.g. an inbound WhatsApp message). Without `external_id`, [`POST /actors`](/docs/api/actors/create-actor) always creates and returns `201 Created`.

### Sign-in through an OAuth provider

An [OAuth connection](./oauth-connections.md#sign-in) with `sign_in: true` signs a person in through any provider whose [OAuth client](./oauth-clients.md#identity) declares `identity`: its callback finds the actor holding the identity `<provider>:<account id>` (`x:1234567890`, `google:1089…`), or creates it, the same find-or-create as [`POST /actors`](/docs/api/actors/create-actor), and hands your app a single-use `sign_in_code`. [`POST /api/v1/oauth-connections/sign-in/verify`](/docs/api/oauth-connections/verify-oauth-sign-in) trades it for an [actor token](./actor-tokens.md); an unknown, spent, expired or other-project code is `400 OAUTH_SIGN_IN_CODE_INVALID`. Create actors for people known before their first sign-in with that `external_id`, and the sign-in finds them.

### Identities

An actor has sign-in identities, `<provider>:<id>` strings (`email:ada@example.com`, `x:1234567890`, `google:1089…`), each unique within its project, so one person signing in several ways is one actor. Its `external_id` is one of them. Every find-or-create of an actor resolves through them: [`POST /actors`](/docs/api/actors/create-actor) with `external_id`, and a [sign-in](./oauth-connections.md#sign-in).

| Field        | Type           | Description                                                                                                                                                                                   |
| ------------ | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `identity`   | string         | `<provider>:<id>`                                                                                                                                                                             |
| `provider`   | string \| null | The part before the first `:`; `null` for an `external_id` without one                                                                                                                        |
| `source`     | object         | `{ type: "oauth_client", id }`: the OAuth client that proved it, kept after the client is deleted; `{ type: "caller", principal_type, principal_id, acts_for }`: the principal that linked it |
| `created_at` | string         | ISO 8601 timestamp                                                                                                                                                                            |

- [`GET /actors/{actor_id}/identities`](/docs/api/actors/list-actor-identities) lists them (`actors:ListActorIdentities`).
- [`POST /actors/{actor_id}/identities`](/docs/api/actors/link-actor-identity) with `{ "identity": "<provider>:<id>" }` links one as the caller (`actors:LinkActorIdentity`): `201`, or `200` when the actor already holds it. An identity another actor of the project holds is `409 IDENTITY_ALREADY_LINKED`, whose message and `meta` name no actor.
- An [OAuth connection with `link: true`](./oauth-connections.md#linking-an-identity) links the identity the provider proves.
- A sign-in through an OAuth client with [`link_verified_email`](./oauth-clients.md#linking-the-verified-email) links the `email:<address>` the provider verified, so the person is one actor whether added by email or signed in with the provider first.
- [`DELETE /actors/{actor_id}/identities/{identity}`](/docs/api/actors/unlink-actor-identity) unlinks one (`actors:UnlinkActorIdentity`); the actor's last is `400 IDENTITY_LAST` unless `allow_last=true`, which also asks `actors:UnlinkLastActorIdentity`. An actor with no identity keeps its data and is reached by its id; no sign-in finds it until one is linked, so set it only for an actor nobody signs in as. Unlinking the identity that is its `external_id` clears `external_id`.

[Deleting the actor](#deleting-an-actor) deletes its identities.

### Groups

An [actor group](./actor-groups.md) holds actors who act together under shared policies, each an `admin` or a `member`; an actor may be in any number of them.

### Owners

An actor may be owned by another actor of its project, such as each profile of one person owned by the actor the person signs in as. Ownership is what your app makes of it; the engine keeps it one level deep and with the owner through a [join](#joined-actors).

- [`PATCH /actors/{actor_id}`](/docs/api/actors/update-actor) with `owner_actor_id` sets it, `null` clears it. An actor outside the project is `400 ACTOR_NOT_FOUND`.
- One level: an owner is owned by none and an owned actor owns none, also under writes at once. Otherwise `409 ACTOR_OWNER_NESTED`, `meta.reason` `owner_owned`, `actor_owns` or `self`.
- Only your app's server writes it: a [request serving an actor](#work-an-actors-turn-starts), its own access token included, is `403 ACTOR_OWNER_WRITE_REFUSED` whatever its policies grant.
- [`GET /actors`](/docs/api/actors/list-actors) with `owner_actor_id` lists what an actor owns; the id of an actor joined into another lists what the actor that stays owns.
- Deleting an actor that owns others is `409 ACTOR_OWNS_ACTORS` (`meta.owned` counts them) until they are deleted. Deleting the project with `force=true` deletes them all.

### Agent and Chat Linking

An Actor links to an Agent or a Chat, not both; the link selects the AI backend for generate calls for the actor.

- `agent_id` links an Agent; `chat_id` a Chat. Either must be in the actor's project.
- `null` in [`PATCH /actors/:id`](/docs/api/actors/update-actor) unlinks.
- Both in one request: `400 Bad Request`.

### Per-Actor Memory

An actor has no memory field; retrieval scope comes from the agent's `knowledge_config` only. Keep the actor→store mapping in your application and pass it per call.

Create one [memory store](./memories.md) per end user (keyed by `external_id`, for instance) and name it in the generate body:

```json
{
  "knowledge_config": {
    "memory_store_ids": ["mstore_V1StGXR8Z5jdHi6B"],
    "write_memory_store_id": "mstore_V1StGXR8Z5jdHi6B"
  }
}
```

`memory_store_ids` is **unioned** with the agent's stored config and `tags` pairs are merged, so a per-actor store extends the shared scope. Without a mapping table, tag the store (`tags`, e.g. `{ "actor": "<external_id>" }`) or name it after the `external_id` and look it up with [`GET /memory-stores`](/docs/api/memory-stores/list-memory-stores).

[Deleting an actor](#deleting-an-actor) deletes its memories; a store is project configuration and stays.

### Work an actor's turn starts

A request serves an actor when a turn of that actor makes it (a [`builtin`](./tools.md#builtin) tool call of a [session](./sessions.md) bound to the actor), when it carries an [`On-Behalf-Of`](./tools.md#writing-on-behalf-of-a-tool-call) assertion of such a call, when a project key names the actor in the [`Actor-Id` header](#serving-an-actor-from-your-server), or when the actor's own [access token](./actor-tokens.md#calling-the-api-as-the-actor) authenticates it. Work the request starts serves the same actor: an [orchestration run](./orchestrations.md), a [task](./workflows.md)'s dispatches and a generation with no session of its own run their generations for it, so they read and write [that actor's memories](./memories.md) only. A [playbook case](./playbooks.md#cases-of-an-end-user) serves its own `actor_id`. A request serving an actor reaches [that actor's items](./actor-tokens.md#calling-the-api-as-the-actor) only: another actor's, or one of no actor, is `404`, a listing returns the actor's own, and a create or a listing naming another `actor_id` is `400 ACTOR_MISMATCH` (a create must name the actor).

Of the actors themselves it reaches that one only: [`GET /actors`](/docs/api/actors/list-actors) lists it alone, whatever the filters, and every `/actors/{actor_id}` route (its [identities](#identities) and [tags](#tags) included) answers `404` for any other, whatever the policies. [`POST /actors`](/docs/api/actors/create-actor) creates a new actor for it and finds the served one; an `external_id` any other actor holds is `409 IDENTITY_ALREADY_LINKED`, naming no actor and changing nothing. An actor it created is another one too, so repeating that create is the same `409`.

### Serving an actor from your server

A server that has already authenticated the person acts for them on its project's key, with no [actor token](./actor-tokens.md) to create: it names their actor in `X-Naturali-Engine-Actor-Id` (prefixed by [`NATURALI_ENGINE_HEADER_PREFIX`](../self-hosting/configuration.md#header-prefix)), on any route and on `/mcp`.

```http
POST /api/v1/actor-auth/link/channel-code
Authorization: Bearer sk_…
X-Naturali-Engine-Actor-Id: actor_V1StGXR8Z5jdHi6B
```

- The request [serves the actor](#work-an-actors-turn-starts), and so does the work it starts: it reaches that person's items only, and what is closed to a request serving an actor is closed to it.
- It never widens the key: the request holds the key's own policies, capped by the project's [`actor_policy_ids`](./projects.md#project-actor-cap).
- The key needs `actors:CreateActorToken` on the actor, what creating their token takes; without it the answer is `403 FORBIDDEN`.
- The principal stays the key; the [audit log](./audit-log.md) and playbook records name the actor in `on_behalf_of.actor_id`.
- It takes an API key scoped to the project, or an [IAM token](./iam.md#iam-tokens) that key issued. Another credential is `400 ACTOR_HEADER_INVALID` with `meta.reason: credential`; an id that is no actor of the project, with `meta.reason: actor`.
- A request that already serves an actor may name that one only: another is `400 ACTOR_MISMATCH`.

Your server vouches for the person: set the header from its own session, never from a value the client sends.

### Instructions

`instructions` is injected into the system prompt when a generation is scoped to this actor: persona context (tone, name, constraints) consistent across interactions. `null` in [`PATCH /actors/:id`](/docs/api/actors/update-actor) clears it.

### Filtering

[`GET /actors`](/docs/api/actors/list-actors) filters by `project_id`, `external_id` (exact match — use it to resolve an external identifier to an `actor_` ID), `name` (partial, case-insensitive) and [`owner_actor_id`](#owners), paged with `limit`/`cursor` in the [list envelope](../api/index.md#pagination).

### Project Scope

Project-scoped API keys make `project_id` optional (omitted defaults to the key's project; a different project is `403`); JWT callers must supply it on writes. See [Implicit project id](./api-keys.md#implicit-project-id).

### Tokens for an actor

A project's [actor issuer](./actor-issuer.md) signs short-lived tokens naming an actor (`sub`) and its `external_id`. An `http` tool sends one with [`execute.auth.type: actor_token`](./tools.md#who-a-call-is-for-actor_token-and-caller_token); [actor tokens](./actor-tokens.md) hand one to an application, directly or [after a sign-in](#sign-in-through-an-oauth-provider). [Deleting an actor](#deleting-an-actor) revokes its actor tokens.

### Deleting an actor

[`DELETE /actors/{actor_id}`](/docs/api/actors/delete-actor) deletes the actor and everything that belongs to the person:

| Item | What happens |
| --- | --- |
| [Playbook cases](./playbooks.md#cases-of-an-end-user) of the actor | deleted, a case reading another as upstream before it; their pending decisions are cancelled |
| [Sessions](./sessions.md#deletion) of the actor | deleted with their conversations, messages and turn documents |
| [Conversations](./conversations.md) naming the actor that are no session's | deleted the same way |
| The actor's messages in sessions and conversations that are not theirs | deleted with their turn documents and every message naming one |
| [Addresses](./addresses.md) of the actor | deleted with their channel conversations and the messages stored from the provider. What a conversation several people share held of the others is [deleted right after](./addresses.md#when-the-data-is-deleted) |
| [Memories](./memories.md) of the actor | deleted; their stores stay |
| [OAuth connections](./oauth-connections.md) of the actor | revoked at the provider when it has a revocation endpoint, then deleted |
| [Actor tokens](./actor-tokens.md) and [identities](#identities) | deleted |
| [Subscriptions](./subscriptions.md) of the actor | deleted, with nothing cancelled at the gateway; one it will renew [refuses the delete](./subscriptions.md#deleting-the-subscriber) |

The answer is `200` with the actor's `id` and `removed`, a count per kind. Records of the project's operation stay: a generation's and a usage event's attribution to the actor is cleared, a usage event keeps the actor's ID for billing, and an [exception](./exceptions.md) keeps the ID it was filed under.

### Joined actors

The server may join an actor into another of the same person, such as a chat's contact into the person's account when [the chat is linked](./actor-auth.md#what-happens-to-what-the-chat-holds). No route does it by itself, and it cannot be undone. The actor that goes keeps its id and nothing else:

- Its id names the actor that stays: in a path, in `actor_id`, in a quota's `scope_ref` and as a case's `subject`. Permissions are checked on the actor that stays.
- `DELETE` with its id is `409 ACTOR_JOINED` and deletes nothing; `meta.actor_id` names the actor that stays, to a caller who may delete it. A [formation](./formations.md) holding it is refused the same way: set `deletion_policy: retain` to let go of it. Deleting the actor that stays deletes every id that leads to it.
- Its access and refresh tokens are refused. Work started with them goes on, for the actor that stays.
- Its [playbook cases](./playbooks.md#cases-of-an-end-user), [memories](./memories.md), [addresses](./addresses.md), [identities](#identities), [orchestration runs](./orchestrations.md#whose-run-it-is), groups and quotas are the other's. In a group with both, the higher role stays.
- An account's sessions, conversations and [OAuth connections](./oauth-connections.md) are the other's too; of two connections of one client, the staying actor's is kept and the other is revoked. A chat's are erased, like its messages.
- The actors it [owns](#owners) are owned by the other. A join is refused while either actor is owned by another, so ownership stays one level.
- Records of who did what (usage, generations, audit) keep the id they were written with.

| Environment Variable | Required | Description |
| --- | --- | --- |
| `ACTOR_UNION_WORKER_DISABLED` | No | `true` keeps this process from finishing joins: erasing what is not kept, and moving what work already running still writes |
| `ACTOR_UNION_WORKER_INTERVAL_MS` | No | How often each process looks for a join to finish. Default `5000` |

### Tags

Key-value string pairs managed via `tags` or the tag sub-endpoints, matched by `iam:ResourceTag/<key>`. `tags` on [`PATCH /api/v1/actors/{actor_id}`](/docs/api/actors/update-actor) replaces the whole bag; omit it to keep the bag. [`GET /api/v1/actors`](/docs/api/actors/list-actors) filters by pair with `?tags=key:value` (repeatable, all must match). SRN type `actor` (`srn:project/proj_ABC/actor/actor_123`). See [IAM — Tags](iam.md#tags) and [SRNs](iam.md#naturali-engine-resource-names-srns).

## Examples

### Create an actor

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine create-actor \
  --project-id proj_ABC \
  --name Alice \
  --external-id +15551234567
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
// SDK
import { NaturaliEngineClient } from '@naturali/engine-sdk';
const naturaliEngine = new NaturaliEngineClient({
  baseUrl: 'https://api.example.com',
  token: 'sk_...',
});

const { data, error } = await naturaliEngine.actors.createActor({
  body: {
    project_id: 'proj_ABC',
    name: 'Alice',
    external_id: '+15551234567',
  },
});
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST https://api.example.com/api/v1/actors \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{
    "project_id": "proj_ABC",
    "name": "Alice",
    "external_id": "+15551234567"
  }'
```

</TabItem>
</Tabs>

With `external_id` the call is an idempotent upsert: `201` first, `200` thereafter ([external_id and Idempotent Creation](#external_id-and-idempotent-creation)). Policy examples: [IAM — Examples](iam.md#examples).

### Get an actor

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine get-actor --actor-id actor_123
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data, error } = await naturaliEngine.actors.getActor({
  path: { actor_id: 'actor_123' },
});
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl https://api.example.com/api/v1/actors/actor_123 \
  -H "Authorization: Bearer <token>"
```

</TabItem>
</Tabs>
