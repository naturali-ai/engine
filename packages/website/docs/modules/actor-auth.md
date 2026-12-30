---
description: 'Actor auth signs a person in as an actor by a six-digit code emailed through your delivery URL, or by a static code fixed for one address.'
---

import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';

# Actor Auth

Actor auth signs a person in as an [actor](./actors.md) by a code emailed to them, or by a static code fixed for one address, and links an email address to an actor the same way. A code sent from a [channel](./channels.md) links that chat, such as a WhatsApp number.

## Overview

[`POST /api/v1/actor-auth/code`](/docs/api/actor-auth/send-actor-sign-in-code) issues a six-digit code for an address and `POST`s it, signed, to the deployment's delivery URL, which sends the email. [`POST /api/v1/actor-auth/code/verify`](/docs/api/actor-auth/verify-actor-sign-in-code) spends the code and returns an [actor token](./actor-tokens.md) for the actor whose identity is `email:<address>`, creating it when none holds it. An application's backend calls both with its project credential.

A static code is a fixed code for one address, for a person who reads no inbox: an app store reviewer, a demo account, an end-to-end test. While it holds, asking for a code for that address delivers nothing and issues the static code.

An actor links another address: [`POST /api/v1/actor-auth/link/code`](/docs/api/actor-auth/send-actor-link-code) emails a link code, and [`POST /api/v1/actor-auth/link/verify`](/docs/api/actor-auth/verify-actor-link-code) spends it and adds `email:<address>` to the actor the request serves. [`POST /api/v1/actor-auth/link/channel-code`](/docs/api/actor-auth/create-actor-channel-link-code) links [an address of a channel](#linking-a-channel-address), such as a WhatsApp number.

> See the [Permissions Reference](../permissions.md) for the IAM action strings for this module.

## Data Model

A code is never returned, except a channel link code to the actor that asks for it; the server keeps its SHA-256 hash.

| Field        | Type    | Description                                                 |
| ------------ | ------- | ----------------------------------------------------------- |
| `email`      | string  | The address, trimmed and lowercased; at most 320 characters |
| `code`       | string  | Six digits, valid for 10 minutes                            |
| `attempts`   | integer | Wrong codes tried; the fifth spends the code                |
| `purpose`    | string  | `sign_in` or `link`; a code redeems only for its purpose    |
| `expires_at` | string  | When the code expires                                       |

A static code returns no code either:

| Field          | Type    | Description                                                      |
| -------------- | ------- | ---------------------------------------------------------------- |
| `id`           | string  | Public ID (`astc_` prefix)                                       |
| `srn`          | string  | `srn:project/<project_id>/actor_auth_static_code/<id>`           |
| `project_id`   | string  | The owning project                                               |
| `email`        | string  | The address, trimmed and lowercased; one static code per address |
| `code`         | string  | Write-only: six digits, stored as its hash                       |
| `expires_at`   | string  | When the code stops working; `null` holds until it is deleted    |
| `last_used_at` | string  | The last sign-in with it; `null` before the first                |
| `use_count`    | integer | Sign-ins with it                                                 |
| `created_at`   | string  | Creation time                                                    |
| `updated_at`   | string  | Last change                                                      |

Link verify returns the actor's [identity](./actors.md) record. Sign-in verify returns the [actor token](./actor-tokens.md#data-model) fields, with its first `access_token` and `refresh_token`, and:

| Field     | Type    | Description                            |
| --------- | ------- | -------------------------------------- |
| `created` | boolean | Whether this sign-in created the actor |

A channel link code:

| Field        | Type           | Description                                                                              |
| ------------ | -------------- | ---------------------------------------------------------------------------------------- |
| `channel_id` | string         | The channel the person writes to                                                         |
| `code`       | string         | `LINK-XXXX-XXXX-XXXX-XXXX`, 80 random bits, valid for 10 minutes                          |
| `url`        | string \| null | Opens the chat with the code written, not sent (WhatsApp); `null` for a kind without one |
| `expires_at` | string         | When the code stops working if nobody sent it                                            |

Redeem returns no token:

| Field      | Type    | Description                           |
| ---------- | ------- | ------------------------------------- |
| `actor_id` | string  | The actor the code signs in           |
| `created`  | boolean | Whether this redeem created the actor |

## Key Concepts

### Delivery

The server `POST`s `{ "email", "code", "purpose", "project_id", "expires_at" }` to `NATURALI_ENGINE_ACTOR_SIGN_IN_CODE_DELIVERY_URL`, signed with `NATURALI_ENGINE_ACTOR_SIGN_IN_CODE_DELIVERY_SECRET` in the signature header formation handlers verify (`X-Naturali-Engine-Signature` by default, `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`). The receiver sends the email. Any `2xx` is delivered; a code is not retried.

- Send answers `204` whether or not the receiver accepted it. A failed delivery is recorded on the request as `ACTOR_SIGN_IN_CODE_DELIVERY_FAILED` and logged, without the code.
- With no delivery URL set, send is `503 ACTOR_SIGN_IN_CODE_DELIVERY_NOT_CONFIGURED`.
- `purpose` is `sign_in` or `link`, so the receiver can word the email for each.
- A new code replaces the address's previous one of the same purpose.
- The code appears in no response, log, event, webhook or audit entry.
- The same URL receives [the notice of a linked chat](#the-email-a-linked-chat-sends), which has no `code`: read `purpose` first.

### Limits

| Limit                         | Refusal                                                   |
| ----------------------------- | --------------------------------------------------------- |
| One code a minute per address | `429 ACTOR_SIGN_IN_CODE_ADDRESS_LIMIT`                    |
| Ten codes a day per address   | `429 ACTOR_SIGN_IN_CODE_ADDRESS_LIMIT`                    |
| Codes a day per project       | `429 ACTOR_SIGN_IN_CODE_PROJECT_LIMIT`, with `meta.limit` |

Sign-in and link codes count against the same limits. The project limit is `NATURALI_ENGINE_ACTOR_SIGN_IN_CODES_PER_PROJECT_PER_DAY`. A malformed address is `400 VALIDATION_FAILED` (`meta.field: email`).

### Verifying a code

| Code                             | Answer                                  |
| -------------------------------- | --------------------------------------- |
| Matches a live code              | `201`, the code spent                   |
| None, spent or another project's | `401 INVALID_TOKEN`                     |
| Expired                          | `401 EXPIRED_TOKEN`                     |
| The fifth wrong code             | `429 TOO_MANY_ATTEMPTS`, the code spent |

The actor is the one holding the [identity](./actors.md) `email:<address>`, whichever actor it was linked to; else a new actor with it as its `external_id` and `name`. The token is minted as by [`POST /api/v1/actor-tokens`](/docs/api/actor-tokens/create-actor-token): `audience` and `policy_ids` follow [the token grant](./actor-tokens.md#the-token-grant). A refusal of the token leaves the code unspent.

### Signing in only an existing actor

`create_actor: false` signs in only an address an actor already holds. On [`POST /api/v1/actor-auth/code`](/docs/api/actor-auth/send-actor-sign-in-code), an address no actor holds gets no code and nothing is delivered; the answer is still `204`, and the request still counts against the address's and the project's limits, so the answer never says which addresses are actors. On verify and redeem, such an address is `400 ACTOR_SIGN_IN_IDENTITY_UNKNOWN` after the code checks out, no actor is created and the code stays unspent; with `false`, `actors:CreateActor` is not needed.

### Redeeming a code for its actor

[`POST /api/v1/actor-auth/code/redeem`](/docs/api/actor-auth/redeem-actor-sign-in-code) spends a code like verify and answers `actor_id` and `created`, with no actor token: for a backend that keeps its own session or grant for the person, so it needs neither `audience` nor `policy_ids`. A code is spent once, at either route; a static code redeems as a delivered one, and the first actor it creates is tagged `test: true`. A link code never redeems.

### Linking an address

A link code is asked for and spent by a request that [serves an actor](./actors.md#work-an-actors-turn-starts): the actor's access token ([`POST /api/v1/actor-auth/code/verify`](/docs/api/actor-auth/verify-actor-sign-in-code) or [`POST /api/v1/actor-tokens`](/docs/api/actor-tokens/create-actor-token) returns one), a project key naming the actor in the [`Actor-Id` header](./actors.md#serving-an-actor-from-your-server), or a tool server's project credential carrying an [`On-Behalf-Of`](./tools.md#writing-on-behalf-of-a-tool-call) assertion of a call made for the actor. A request that serves no actor, a project credential with neither the header nor an assertion included, is `403 SERVED_ACTOR_REQUIRED`. Both routes check their own action on the calling credential, `actor-auth:SendActorLinkCode` and `actor-auth:VerifyActorLinkCode`: a credential denied them is `403 FORBIDDEN` under the header or On-Behalf-Of too, while its other calls for the actor pass.

Verifying adds the identity `email:<address>` to the served actor, as [`POST /api/v1/actors/{actor_id}/identities`](/docs/api/actors/link-actor-identity) does, with the calling credential as its `source`: the actor under its own token, the project key otherwise. [`GET /api/v1/actors/{actor_id}/identities`](/docs/api/actors/list-actor-identities) shows each identity's `source`, and [`DELETE /api/v1/actors/{actor_id}/identities/{identity}`](/docs/api/actors/unlink-actor-identity) revokes it. A later sign-in by that address reaches the same actor.

| Link code                       | Answer                                               |
| ------------------------------- | ---------------------------------------------------- |
| Links the address               | `201`, the code spent                                |
| The actor already holds it      | `200`, the code spent                                |
| Another actor holds the address | `409 IDENTITY_ALREADY_LINKED`, naming no actor; kept |
| None, spent, or a sign-in code  | `401 INVALID_TOKEN`                                  |
| Expired                         | `401 EXPIRED_TOKEN`                                  |
| The fifth wrong code            | `429 TOO_MANY_ATTEMPTS`, the code spent              |

A link code never signs in, and a sign-in code never links. An OAuth provider account links through [`POST /api/v1/oauth-connections`](/docs/api/oauth-connections/create-oauth-connection) with `link: true`.

### Linking a channel address

A signed-in person links the chat they write from, so their [playbook](./playbooks.md) cases, memories and sessions are the same there and in the app. Whoever holds the chat proves it, and nobody else can bind it.

1. The app calls [`POST /api/v1/actor-auth/link/channel-code`](/docs/api/actor-auth/create-actor-channel-link-code) for the actor the request serves, as the other [link routes](#linking-an-address) do, and shows `url` or `code`. The body names no actor: a person asks only for themselves. `bring_cases` carries what the person chose for [what the chat holds](#what-happens-to-what-the-chat-holds).
2. The person sends the code to the channel in a direct message.
3. The chat answers with the account's name in quotes and part of an email it proved, says what linking does, to the chat's cases included, and asks for a yes. Nothing is bound yet. An email written in the name is left out.
4. Only `yes`, `sim`, `sí` or `si`, as the next message of the same address and within 10 minutes, binds the [address](./addresses.md#the-actor-an-address-speaks-as) to the actor.

The app reads the outcome in [`GET /api/v1/addresses?actor_id=`](/docs/api/addresses/list-addresses). The person unlinks [from the chat](#unlinking-from-the-chat), or the app with [`PATCH /api/v1/addresses/{address_id}`](/docs/api/addresses/update-address) and `actor_id: null`: the chat's conversations are erased, the account keeps its cases, and the next message is a new contact's.

An address is the project's, so linking it covers the person's chats on every channel that names them the same.

#### What happens to what the chat holds

Ask the person in your application, before you ask for the code, whether to bring the chat's cases, and send the answer as `bring_cases`:

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine create-actor-channel-link-code \
  --channel-id channel_ABC \
  --language pt-BR \
  --bring-cases true
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
import { NaturaliEngineClient } from '@naturali/engine-sdk';
const naturaliEngine = new NaturaliEngineClient({
  baseUrl: 'https://api.example.com',
  token: '<actor token>',
});

const { data, error } = await naturaliEngine.actorAuth.createActorChannelLinkCode({
  body: { channel_id: 'channel_ABC', language: 'pt-BR', bring_cases: true },
});
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST https://api.example.com/api/v1/actor-auth/link/channel-code \
  -H "Authorization: Bearer <actor token>" \
  -H "Content-Type: application/json" \
  -d '{ "channel_id": "channel_ABC", "language": "pt-BR", "bring_cases": true }'
```

</TabItem>
</Tabs>

| Held by the actor created for the address | `bring_cases: true`, the default | `bring_cases: false` |
| --- | --- | --- |
| Playbook cases and memories | Move to the account, which cannot be undone | Erased |
| Conversations, sessions and OAuth connections | Erased | Erased |
| The actor | [Joined](./actors.md#joined-actors) into the account: its id answers the account | Erased |

The chat asks once, and its question says which of the two a yes does. With neither a case nor a memory it speaks only of the conversations, and with an OAuth connection it adds that the connected accounts are disconnected. A yes does everything at once or nothing:

- A case begun after the question follows the choice. When the question spoke of no case or no connection and the chat has one by then, the yes links nothing and the chat asks again, saying what becomes of it.
- When the cases cannot be moved, such as while a [policy](./policies.md) names the chat's actor, nothing is linked, moved or erased. The chat says so, and that the person may try again or choose in your application not to bring them.
- An actor of your own that the address speaks as keeps everything: only what was created for the address moves or is erased.

The yes ends the conversations: no later message continues one. What is erased is [deleted right after](./addresses.md#when-the-data-is-deleted), whatever happens to the channel or the account meanwhile.

No agent reads a code, the question or its answer, and no event, session or delivery stores a code. It works the same on every channel kind.

The app states the language the person reads it in as `language`, a tag such as `pt-BR`. From a code that works on, the chat asks and answers about the link in it, whatever the channel's [action](./channels.md#actions) sets. Without it the action's `language` applies, and without either the chat reads English. English, Portuguese and Spanish are written; any other language reads English. A code that does not work, and everything else the channel says, keep the action's language.

| What is sent | What happens |
| --- | --- |
| A code that is wrong, used, expired, replaced by the actor's next one or of another channel | The same answer for all; nothing is bound. After five in an hour, the address's codes are not read for the rest of the hour |
| A code in a group, server or thread others read | The code stops working, where the channel receives the message: a Discord channel reads a server only with `mention_threads` on. Nothing is bound |
| A code from an address bound to another actor | Refused, naming nobody. It is moved only once it is unlinked, and the chat says how |
| A code from an address bound to the same actor | The chat says it is already linked |
| Anything but a yes after the question | Nothing is bound, and a later yes binds nothing |
| A yes from another address, in a group, written before the question arrived or told twice by the provider | Nothing is bound |
| A yes after the actor was deleted | Nothing is bound |
| A yes when the cases to bring cannot be moved | Nothing is bound, moved or erased, and the code is spent |
| A yes when the chat got its first case, memory or connection after the question | Nothing is bound yet: the chat asks again, for another 10 minutes |

| Refusal of the route | When |
| --- | --- |
| `400 CHANNEL_NOT_FOUND` | The channel is not of the project |
| `409 CHANNEL_NOT_LINKABLE` | The channel is not active, or takes no direct message |
| `409 ACTOR_MINTED_FOR_ADDRESS` | The actor was created for an address, not signed in |
| `429 CHANNEL_LINK_CODE_LIMIT` | The actor got twenty codes in the last day (`meta.limit`) |

Show a code only to the person signed in: whoever sends it from their own chat, and says yes, reaches that account.

#### The email a linked chat sends

Each link emails the account's owner, so a link they did not make does not go unseen. The server `POST`s to the [delivery URL](#delivery), signed the same way, and the receiver mails `subject` and `text` as they are:

| Field        | Type           | Description                                                                                  |
| ------------ | -------------- | -------------------------------------------------------------------------------------------- |
| `email`      | string         | The first address the account proved, its oldest `email:` [identity](./actors.md)            |
| `purpose`    | string         | `channel_linked`                                                                             |
| `project_id` | string         | The project                                                                                  |
| `language`   | string \| null | The language the chat was answered in; `subject` and `text` are in English, Portuguese or Spanish |
| `subject`    | string         | Names the channel and the project                                                            |
| `text`       | string         | Plain text, its paragraphs split by a blank line: what was linked, what it opens and how to undo it |
| `channel`    | string         | The channel's `kind`                                                                         |
| `contact`    | string         | The contact, masked, such as `•••7777`                                                       |
| `linked_at`  | string         | When the chat was linked                                                                     |

It holds no code and no name the contact chose. The text sends an owner who did not make the link to your application to undo it, so list the account's [addresses](./addresses.md) there and let the person release one. It tells one who did the [word that unlinks from the chat](#unlinking-from-the-chat).

The notice is queued with the link and sent after it: the link neither waits for it nor is undone by it. A `2xx` ends it; anything else is retried with the same body for about three hours, so a receiver that mails and then fails to answer may get it again. It is not sent to an account that proved no email, which links as usual, nor where no delivery URL is set.

### Unlinking from the chat

The person of a linked chat releases it without the account or an operator. The chat tells the word when it says it is linked.

1. The person sends `UNLINK`, or `DESVINCULAR` in Portuguese and Spanish, alone in a direct message. Either is taken in any language, in any case.
2. The chat names the account, says that what was said in the contact's chats is deleted and that everything saved in the account stays in it, and asks for a yes.
3. Only a yes, as the next message of the same address on the same channel and within 10 minutes, releases the [address](./addresses.md#the-actor-an-address-speaks-as), on every channel at once.

It releases an address as `actor_id: null` does, whoever bound it: a code or [`PATCH /api/v1/addresses/{address_id}`](/docs/api/addresses/update-address). Cases, memories and connections stay in the account, those that came from the chat included. The next message is a new contact's, and the address can be linked again. No agent reads the word, the question or its answer.

The chat asks and answers in the `language` the app stated for the link. A link's request is kept for two days: after them, and for an address bound another way, it is the language of the channel's [action](./channels.md#actions).

| What is sent | What happens |
| --- | --- |
| A message that has the word among others | The agent reads it |
| The word in a group, server or thread others read, or in a chat bound to no actor | The agent reads it |
| Anything but a yes after the question | Nothing is unlinked, and a later yes unlinks nothing |
| A link code after the question | The question is over, and the code is read |
| A yes from another address or channel, in a group, or written before the question arrived | Nothing is unlinked |
| A yes after the address was released or bound to another actor | Nothing changes |

### Static codes

[`POST /api/v1/actor-auth/static-codes`](/docs/api/actor-auth/create-static-code) declares a code for one address. Until its `expires_at`, or until [`DELETE /api/v1/actor-auth/static-codes/{static_code_id}`](/docs/api/actor-auth/delete-static-code):

- A sign-in code send issues the static code and calls no delivery URL; it works with none configured. The [limits](#limits) still count it.
- The issued code then behaves as a delivered one: spent by a sign-in, expired after 10 minutes, destroyed by the fifth wrong guess. Each sign-in adds to `use_count` and sets `last_used_at`.
- An actor its sign-in creates carries the tag `test: true`; an actor found by its identity is left as it is.
- A second static code for the address is `409 STATIC_CODE_EXISTS`, on create and on an update that moves one onto it.
- A code issued from a static code stays redeemable after the static code is deleted, until it expires.

[`PATCH /api/v1/actor-auth/static-codes/{static_code_id}`](/docs/api/actor-auth/update-static-code) changes `email`, `code` or `expires_at`; `expires_at: null` removes the expiry. The code must be six digits (`400 VALIDATION_FAILED`, `meta.field: code`) and an expiry in the future (`meta.field: expires_at`).

A [formation](./formations.md) declares one as `actor_auth_static_code`, with `code` from a `no_echo` parameter; the formation never stores or reads it back, and each update sends it again.

### Who may call

The sign-in routes are authorized on the project (`srn:project/<project_id>/actor_sign_in_code`): send needs `actor-auth:SendActorSignInCode`; verify needs `actor-auth:VerifyActorSignInCode`, `actors:CreateActor` and `actors:CreateActorToken`; redeem needs `actor-auth:RedeemActorSignInCode` and `actors:CreateActor`. With `create_actor: false`, neither needs `actors:CreateActor`. A refused verify or redeem leaves the code unspent. The link routes need `actor-auth:SendActorLinkCode`, `actor-auth:VerifyActorLinkCode` and `actor-auth:CreateActorChannelLinkCode` on the calling credential: an actor token gets them from its `policy_ids`, a project credential serving the actor from its own policies.

Static codes are authorized on `srn:project/<project_id>/actor_auth_static_code/<id>`: `actor-auth:ListStaticCodes`, `actor-auth:CreateStaticCode`, `actor-auth:GetStaticCode`, `actor-auth:UpdateStaticCode` and `actor-auth:DeleteStaticCode`.

## Configuration

| Environment Variable                                      | Required     | Description                                                                                             |
| --------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------- |
| `NATURALI_ENGINE_ACTOR_SIGN_IN_CODE_DELIVERY_URL`         | No           | The `http(s)` URL codes and notices of linked chats are `POST`ed to. Unset, send is `503` except for an address with a static code, and no notice is sent. |
| `NATURALI_ENGINE_ACTOR_SIGN_IN_CODE_DELIVERY_SECRET`      | With the URL | The secret deliveries are signed with. A URL without it stops the server at boot.                       |
| `NATURALI_ENGINE_ACTOR_SIGN_IN_CODES_PER_PROJECT_PER_DAY` | No           | Codes one project may ask for in 24 hours (default `1000`); a positive integer.                         |

## Examples

### Send a code

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine send-actor-sign-in-code --email ada@example.com
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
import { NaturaliEngineClient } from '@naturali/engine-sdk';
const naturaliEngine = new NaturaliEngineClient({
  baseUrl: 'https://api.example.com',
  token: 'sk_...',
});

const { error } = await naturaliEngine.actorAuth.sendActorSignInCode({
  body: { email: 'ada@example.com' },
});
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST https://api.example.com/api/v1/actor-auth/code \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{ "email": "ada@example.com" }'
```

</TabItem>
</Tabs>

### Verify a code

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine verify-actor-sign-in-code \
  --email ada@example.com \
  --code 042917 \
  --audience https://app.example.com \
  --policy-ids '["pol_ABC"]'
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data, error } = await naturaliEngine.actorAuth.verifyActorSignInCode({
  body: {
    email: 'ada@example.com',
    code: '042917',
    audience: 'https://app.example.com',
    policy_ids: ['pol_ABC'],
  },
});
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST https://api.example.com/api/v1/actor-auth/code/verify \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{ "email": "ada@example.com", "code": "042917", "audience": "https://app.example.com", "policy_ids": ["pol_ABC"] }'
```

</TabItem>
</Tabs>

### Link an address to a signed-in actor

Called with the person's actor access token.

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine send-actor-link-code --email ada@example.com
naturali-engine verify-actor-link-code --email ada@example.com --code 042917
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const actorClient = new NaturaliEngineClient({
  baseUrl: 'https://api.example.com',
  token: '<actor access token>',
});

const sent = await actorClient.actorAuth.sendActorLinkCode({
  body: { email: 'ada@example.com' },
});
if (sent.error) throw new Error(JSON.stringify(sent.error));

const { data, error } = await actorClient.actorAuth.verifyActorLinkCode({
  body: { email: 'ada@example.com', code: '042917' },
});
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST https://api.example.com/api/v1/actor-auth/link/code \
  -H "Authorization: Bearer <actor access token>" \
  -H "Content-Type: application/json" \
  -d '{ "email": "ada@example.com" }'

curl -X POST https://api.example.com/api/v1/actor-auth/link/verify \
  -H "Authorization: Bearer <actor access token>" \
  -H "Content-Type: application/json" \
  -d '{ "email": "ada@example.com", "code": "042917" }'
```

</TabItem>
</Tabs>
### Link a WhatsApp number to a signed-in actor

Called with the person's actor access token. Show `url` as a link or a QR code.

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine create-actor-channel-link-code \
  --channel-id chan_V1StGXR8Z5jdHi6B \
  --language pt-BR
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const actorClient = new NaturaliEngineClient({
  baseUrl: 'https://api.example.com',
  token: '<actor access token>',
});

const { data, error } =
  await actorClient.actorAuth.createActorChannelLinkCode({
    body: { channel_id: 'chan_V1StGXR8Z5jdHi6B', language: 'pt-BR' },
  });
if (error) throw new Error(JSON.stringify(error));
console.log(data.url ?? data.code);
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST https://api.example.com/api/v1/actor-auth/link/channel-code \
  -H "Authorization: Bearer <actor access token>" \
  -H "Content-Type: application/json" \
  -d '{ "channel_id": "chan_V1StGXR8Z5jdHi6B", "language": "pt-BR" }'
```

</TabItem>
</Tabs>

### Declare a static code

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine create-static-code \
  --email review@example.com \
  --code 482913 \
  --expires-at 2027-01-31T00:00:00.000Z
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data, error } = await naturaliEngine.actorAuth.createStaticCode({
  body: {
    email: 'review@example.com',
    code: '482913',
    expires_at: '2027-01-31T00:00:00.000Z',
  },
});
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST https://api.example.com/api/v1/actor-auth/static-codes \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{ "email": "review@example.com", "code": "482913", "expires_at": "2027-01-31T00:00:00.000Z" }'
```

</TabItem>
</Tabs>
