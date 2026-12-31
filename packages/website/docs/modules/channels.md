---
description: "Connect a messaging account to an agent, so the people who write to it are answered."
---

import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';

# Channels

A channel is one messaging account whose incoming messages are answered by an [agent](./agents.md) or a fixed text.

## Overview

A channel's `kind` is the messaging product it connects to; [`GET /channel-kinds`](/docs/api/channels/list-channel-kinds) lists the ones the deployment connects, and another is `400 UNKNOWN_CHANNEL_KIND`. What each connects with is under [Kinds](#kinds).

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
| `connection_error` | object \| null | Why the provider refuses the connection the channel receives messages on: `CHANNEL_CONNECTION_REFUSED`, with `meta.reason`, `meta.provider_code` and `meta.refused_at`. The connection stays closed until the channel is updated |
| `default` | object | The [action](#actions) of a message no address and no route decides. An update replaces it whole |
| `default.on_error_text` | string \| null | Sent when a turn fails, in place of the neutral line |
| `default.refusal_texts` | object \| null | What a contact reads when they cannot pay for their turn, keyed by reason; see [When no answer comes](#when-no-answer-comes) |
| `max_context_messages` | integer \| null | Maximum messages of history each turn reads ([Context window](./sessions.md#context-window)); the session default when null |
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

A channel carries no `policy_ids`. Its [grant](./iam.md#grant-and-caps) is derived: `agents:CreateAgentGeneration` on the agents its `default`, its active routes and the project's addresses of its `kind` name, read at each start. The turn of its own conversation asks that start alone; no tool call of a contact's turn can write in a session. An agent it stops naming is refused from the next message on. The agent then acts under its own [execution identity](./agents.md#execution-identity).

Writing an agent into a channel, a route or an address requires holding `agents:CreateAgentGeneration` on it, else `403 ACTION_NOT_HELD` ([the writer rule](./iam.md#the-writer-rule)).

`${iam:ActorId}` in the agent's policy is the [actor](./actors.md) of who wrote the message, in a place several people share too. A `run_as: caller` agent is refused every tool that asks a permission.

### From a message to its answer

An accepted message is always answered, deliberately left unanswered, or failed with the contact and the project told, whatever happens to the server.

1. The provider's event is stored before the provider is told it arrived. A redelivered event, or a second event about one message, starts nothing.
2. It is given to what answers it. A message whose agent keeps a dialogue takes its place in the conversation: an [address](./addresses.md), its thread and the agent.
3. A conversation runs one turn at a time. What arrives during a turn is answered after it, and messages one author left waiting get one turn.
4. The answer is stored with the session message it carries, then sent, split where it is longer than the provider takes. One the provider does not take is resent up to 3 times, waiting 1, 4 and 16 seconds, or as long as the provider asks; one asking for more than a minute, or refused for good, ends the resends.
5. An answer replies to the latest message its turn answered. A message gets a second answer only when its turn asked for an [approval](./deciders.md#approvals): what the turn said while it waited, then what the approval leads to, both replying to that message. A turn that waited on a client's tool outputs past its deadline gets the error line, then the answer if the outputs come later.

Work a stopped server left is taken over by another:

| Stopped | What the contact reads |
| --- | --- |
| Before or during the turn | One answer: the turn runs again, up to 3 times in all, so a tool it had called may be called twice |
| After the turn, before the send | One answer, the one the turn gave |
| After the provider took the answer, before that was recorded | The answer, twice where the provider takes no idempotency key. Never none |

A [link code](./actor-auth.md#linking-a-channel-address), the word that [unlinks a chat](./actor-auth.md#unlinking-from-the-chat) and the answers to their questions are taken before step 2: no route, address action or agent reads them. The chat answers in the language the app stated for the link, else in the action's.

### Formatting

An answer is read as markdown, whether an agent wrote it or it is a fixed text such as `message`, `on_error_text` or one of `refusal_texts`. Each kind sends it in what its provider shows:

| In the answer | Discord | WhatsApp | X |
| --- | --- | --- | --- |
| `**bold**` | As written | `*bold*` | `bold` |
| `*italic*` | As written | `_italic_` | `italic` |
| `~~strikethrough~~` | As written | `~strikethrough~` | `strikethrough` |
| `` `code` `` and blocks of code | As written | The same marks, with no language | The code alone |
| `## Heading` | As written | `*Heading*` | `Heading` |
| `[label](url)` | As written | `label (url)` | `label (url)` |
| Lists and quotes | As written | `- `, `1. ` and `> ` | `- `, `1. ` and `> ` |

- Text inside code, an unpaired mark, HTML and a table's bars stay as written. Write `\*` for an asterisk that marks nothing.
- Since the text is markdown, `*text*` is italic on every kind, WhatsApp included.
- WhatsApp shows no mark inside a word, so `un**believ**able` is sent as `unbelievable`.
- An answer over the provider's limit is split as it is sent. A mark the split divides is closed in one message and opened again in the next, and a link goes whole to one of them.

### When no answer comes

| Reason | What the contact reads | Event |
| --- | --- | --- |
| The person [cannot pay](./actor-spend-bindings.md#refusing-spend): `402 ACTOR_SPEND_UNPAYABLE` | The channel's `refusal_texts`, else the neutral line | `channels.turn_refused` |
| A quota, the project's own spend, a pause or an admission refusal | The neutral line | `channels.turn_refused` |
| The turn cannot start for another reason, such as a deleted agent | `on_error_text`, else the neutral line | `channels.turn_refused` |
| The turn fails, or its attempts end | `on_error_text`, else the neutral line | `generations.failed` |
| The turn waits on a client's tool outputs past `CHANNEL_PAUSED_TURN_TIMEOUT_MS` | `on_error_text`, else the neutral line; the answer still follows if the outputs come later | `generations.requires_action` |
| The provider refuses the answer, or takes it and then reports it failed | Nothing | `channels.delivery_failed` |

The neutral line says that the assistant cannot reply and nothing of why, in the action's `language` (English, Portuguese or Spanish). `on_error_text` is for a turn that breaks, and `refusal_texts` for one the person cannot pay, so no turn reads both. Each is sent as you wrote it, whatever the action's `language`. An update of `default` replaces them with it.

`refusal_texts` is keyed by reason:

| Reason | Who reads it |
| --- | --- |
| `unpayable` | A person whose account is missing, frozen or at its floor |
| `unlinked` | The same, where the person's chat is [linked](./actor-auth.md#linking-a-channel-address) to no actor of yours; `unpayable` when left out |

```json
{
  "action": "agent",
  "agent_id": "agent_V1StGXR8Z5jdHi6B",
  "refusal_texts": {
    "unpayable": "You are out of credit. Add more at https://example.com/credit.",
    "unlinked": "Link this chat to your account at https://example.com/chats."
  }
}
```

A linked person whose account was never opened reads `unpayable`, never `unlinked`. In a place several people share, the person is the message's author, and everyone there reads the text. Any other reason, or an empty text, is `400 VALIDATION_FAILED`.

### Sessions of a channel

A conversation keeps one open [session](./sessions.md) with its agent, whose actor is the person's own, or one minted for a place several people share; each message there names its author. A session that expired is replaced and the conversation keeps its actor. [`GET /sessions?system_tags=channel:chan_…`](/docs/api/sessions/list-sessions) lists a channel's sessions, `address:addr_…` an address's.

A turn the API starts on such a session is not sent to the contact. What an [approval](./deciders.md#approvals) asked by a contact's turn leads to is. The `tool_context` that answered the approval waits [encrypted](./deciders.md#answering-an-approval) until that turn starts, then is deleted. A turn that had one and is interrupted after it started does not run again: the contact reads the error line.

### Media

A photo, a voice message or a PDF reaches the agent as text, read by the project's [ingestion rules](./ingestion-rules.md), and is deleted once read. Without a rule that reads it, or above 25 MB, the contact is asked to write instead.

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
| `channels.created` | A channel was connected, through [`POST /channels`](/docs/api/channels/create-channel) or a formation, once its provider is set up; a refused connect or a failed setup announces nothing |
| `channels.message_received` | The channel accepted a message, before anything answers it |
| `channels.turn_refused` | An accepted message started no turn; `error.code` says what refused it |
| `channels.delivery_failed` | The provider refused an answer for good, it was resent until the channel gave up, or the provider took it and then reported it failed; `error.meta` holds the provider's `provider_status`, `provider_code` and `provider_message` |
| `sessions.created` | A new dialogue opened: its session names the channel and the address in `system_tags.channel` and `system_tags.address` |

A channel event's `data` is the channel as [`GET /channels/{channel_id}`](/docs/api/channels/get-channel) answers it, never what it was connected with; a message event adds `surface`, `address_id`, `session_id` and the provider's `message_id`; a refused turn adds `error`, and a refused continuation names the message of the turn it continues, a failed delivery `attempts` and `error`; `attempts` is null for a failure the provider reported after taking the answer. `address_id` and `session_id` are null for an action that keeps neither. A subscriber needs `channels:GetChannel` on the channel. The event holds no text of the message: reading that takes the permission on its [session](./sessions.md).

### Kinds

A provider that does not accept what a channel connects with is `400 CHANNEL_CREDENTIALS_REJECTED`, whose `meta.field` names what to correct; one that does not answer is `502 CHANNEL_PROVIDER_UNAVAILABLE`. Both carry the provider's own `meta.provider_code` and `meta.provider_message` where it gave them. Either way nothing is stored.

#### Discord

Create an application on Discord with a bot, invite the bot to the server, and connect it:

| Field | Description |
| --- | --- |
| `credentials.bot_token` | The bot's token; required |
| `config.application_id` | The application the token is of. Read from Discord when left out; a token of another is `400` |
| `config.modes.dms` | Answers direct messages; `true` by default |
| `config.modes.mention_threads` | Answers mentions in a server, each in a thread; `false` by default. It needs the **Message Content** intent, enabled on the application's Bot page |

| Surface | Address | Conversation |
| --- | --- | --- |
| `dm` | `discord:dm:<user id>` | One per person |
| `guild_thread` | `discord:channel:<text channel id>` | One per thread |

A mention of the bot, or of its own role, opens a thread under the message and is answered there. An agent's thread then goes on without a mention. A mention in a thread somebody else opened is answered in that thread. A route's `match` may name `guild_id`, the server's id.

An action reads these keys under `config.discord`:

| Key | Read by | Description |
| --- | --- | --- |
| `allowed_user_ids`, `allowed_role_ids` | any | Who is answered: a user or, in a server, a member with a role. Empty lists admit everyone. It is read before a thread is opened |
| `use_replied_message` | `agent`, `oneshot`, `message` | A mention with no text, sent as a reply, stands for the message it replies to |
| `empty_mention_text` | `agent`, `oneshot`, `message` | What a mention with no text is answered, running nothing |
| `reply` | `oneshot` | `react` (default) marks the message once the run has called a tool; `mention` answers beside it, notifying its author; `react_or_mention` answers what the agent says, or marks the message when it says nothing; `thread` answers in a thread; `none` answers nothing |
| `reaction` | `oneshot` | The emoji that marks the message; `✅` by default |
| `forward_user_id` | `oneshot` | Pins the author's id on the run's tool calls, as the `discord_user_id` of their [tool context](./agents.md) |

An answer notifies nobody but the author it starts with, whoever its text names.

One process at a time holds a channel's connection to Discord, under a lease. When the server stops, another process resumes the session where it was left, and Discord sends it what was written in between; when it dies, another takes over within 30 seconds. `connection_error.meta.reason` is `invalid_bot_token`, `disallowed_intents` (the Message Content intent is not enabled) or `gateway_rejected`.

#### WhatsApp

`kind: whatsapp` is one phone number on Meta's Cloud API. It has one surface, `dm`, and its addresses are `whatsapp:dm:<the contact's WhatsApp id>`. The deployment needs a Meta app: without `WHATSAPP_APP_SECRET` it does not connect the kind.

| Field | Description |
| --- | --- |
| `config.phone_number_id` | Meta's id of the number; required, and fixed once connected |
| `config.waba_id` | The WhatsApp Business Account that owns it. Required for `embedded_signup`; for `byot`, Meta's own answer comes first |
| `config.credential_source` | `byot` (default), a token of the owner's own Meta app, or `embedded_signup`, one issued to the deployment's app |
| `config.display_phone_number`, `config.verified_name` | What Meta shows for the number. Read-only |
| `credentials.access_token` | The token. With `embedded_signup`, one already exchanged |
| `credentials.code` | With `embedded_signup`, the single-use code of the signup, exchanged for the token. Needs `WHATSAPP_APP_ID` |
| `credentials.pin` | With `embedded_signup`, the 6-digit PIN a number not yet on the Cloud API is registered with; generated, and not kept, when absent |

- Connecting reads the number with the token, subscribes the token's app to the business account and, for `embedded_signup`, registers the number. Only the token is stored. An update that sends `config` or `credentials` does the same, so a [formation](./formations.md) sends `access_token`, never a `code`.
- Deleting the last channel of an `embedded_signup` account unsubscribes the app from it.
- Citations are numbered footnotes at the end of the answer.
- Bold, italic, strikethrough and code are written in [WhatsApp's own marks](#formatting).
- A video, a sticker, a location or a contact card is answered as [media](#media) nobody reads. A reaction gets no answer.
- A `failed` status Meta reports on a message of an answer fails it with `channels.delivery_failed`, Meta's code in `error.meta.provider_code` and its words in `provider_message`; `provider_status` is null. Other statuses are not stored.

In the Meta app, set the webhook's callback URL to `https://<your deployment>/hooks/channels/whatsapp`, its verify token to `WHATSAPP_VERIFY_TOKEN`, and subscribe it to `messages`. One URL serves every channel.

#### X

`kind: x` is one bot account of X, whose direct messages are end-to-end encrypted. It has one surface, `dm`, and its addresses are `x:dm:<the person's X user id>`. X sends each channel's messages to a URL of its own, so the deployment needs `NATURALI_ENGINE_BASE_URL`: without it, it does not connect the kind.

| Field | Description |
| --- | --- |
| `credentials.bot_token` | The bot's token, from Chat bots in the X developer portal; required |
| `credentials.consumer_key`, `credentials.consumer_secret` | The key pair of the app that owns the bot; required |
| `credentials.chat_private_keys` | The exported keys, in base64, of a bot that registered its chat key already. Generated and registered when absent |
| `config.chat_key_version` | The version X gave that key; sent with `chat_private_keys`, or not at all |
| `config.bot_user_id`, `config.username` | The bot's account. Read-only |

- Connecting registers a webhook, a subscription to the bot's messages and, last, the chat key. One X refuses is `502 CHANNEL_PROVISIONING_FAILED`, with X's own words, and what was registered before it is taken back. X takes a few chat keys of a bot each day: past them it is `429 CHANNEL_KEY_REGISTRATION_LIMITED`, with `meta.reset_at` where X says it.
- The keys are the only way to read what people write the bot. They are stored encrypted with the credentials and are fixed: an update takes a new `bot_token` of the same bot and a new key pair of the same app, never other keys.
- Only text is answered. An attachment alone is answered as [media](#media) nobody reads; a reaction, an edit or a message that does not verify gets no answer.
- An answer is encrypted before it is stored to be sent, and each resend is the same message to X.
- Deleting the channel removes the webhook and the subscription. The chat key stays on the account, so connecting the bot again registers another unless `chat_private_keys` is sent.

### Deleting a channel

[`DELETE /channels/{channel_id}`](/docs/api/channels/delete-channel) disconnects it at the provider and deletes its routes, its conversations with their sessions, the actors created for them and the messages stored from the provider. Addresses stay: they belong to the project. The sessions and the actors are [deleted right after the answer](./addresses.md#when-the-data-is-deleted).

### Adding a kind

A kind is a `ChannelDefinition` (`packages/server/src/lib/channelDefinition.ts`) and its line in `channelRegistry.ts`. It states how to verify, parse and post; the shared flow owns storing, ordering, retrying and announcing.

| Seam | What the kind states |
| --- | --- |
| `isAvailable` | Whether the deployment holds what the kind needs, such as its provider app's secret; where it does not, the kind is not connected |
| `connection.connect` | Checks and acquires the credential, in seconds and without the database: `assertFree` refuses an account another channel holds before a single-use code is spent |
| `connection.provision` | Registers at the provider what needs the stored channel, such as a webhook of its own. It passes each id it is given to `saveConfig` before the next step, so `teardown`, which runs when a later one fails, takes it back |
| `transports[].receive` | Verifies the request and names its events: `routingKey` (the account), `dedupeKey` (the event) and `orderKey`, the same for every event of one conversation. It calls no provider. Webhooks arrive at `/hooks/channels/{kind}`, or `/hooks/channels/{kind}/{channel_id}` for one URL per channel |
| `transports[].run` | A socket, held by one process at a time: `onEvent` stores an event, and `saveResumeState` waits for every one before it. The signal's `reason` says whether to leave the session resumable (`handover`) or end it (`over`); a refusal it returns is the channel's `connection_error` |
| `parse` | Reads a stored event, in a worker: it may decrypt or call the provider. A message that names nobody is `addressedToBot: false`, not `null` |
| `handle` | What its own `config` keys make of a message: ignore it, answer a text, or change what the agent reads, its tool context and how a `oneshot` replies. The tool context is stored in plain JSON until the turn settles, so it holds no credential |
| `downloadMedia` | Reads one attachment, and stops at `maxBytes` by itself, before the bytes are in memory |
| `surfaces[].conversation.start` | Opens a thread. It may run twice for one message, so it answers the thread already there where the provider can tell |
| `render` | The answer with its citations, still in markdown |
| `formatting` | The markup the provider reads. The flow turns the answer's markdown into it and splits the result at `textLimit`; a new markup is an entry of `channelMarkup.ts` |
| `surfaces[].prepare` | The provider requests of one part, stored before the first is sent: a resend posts the same ones. `target.beside` says the answer is to one message and joins no dialogue |
| `surfaces[].post` | Sends one request. It passes `idempotencyKey` on where the provider takes one, and throws `postRefused` (`channelPost.ts`) with the provider's status and `Retry-After` |

[Linking an address](./actor-auth.md#linking-a-channel-address) and [unlinking it](./actor-auth.md#unlinking-from-the-chat) run in the shared flow for every kind, [what becomes of the chat's cases](./actor-auth.md#what-happens-to-what-the-chat-holds) included. The definition answers what they need, and each answer is required:

| Field | What they do with it |
| --- | --- |
| `surfaces[].audience` | Takes a code, and the word that unlinks, where it is `one`; ends a code written where it is `many` |
| `composeUrl` | A link that opens the person's chat with the code written and not sent; `null` where the provider has none |
| `title`, `maskContact` | Names the channel and the contact in [the email to the account's owner](./actor-auth.md#the-email-a-linked-chat-sends), never the whole contact |
| `connection.reaches` | Refuses a code for a channel whose settings deliver no `one` surface; `null` where all are delivered |
| `sentAt` of a message | Takes no yes written before the question was sent, though it arrives after. `null` where the provider tells no time: only the time of arrival counts then |

Linking sees only what reaches the shared flow. A kind that drops messages unstored asks `endsLinkCode` (`channelLinkCode.ts`) of one others can read, and passes that on.

Only the delivery worker calls `post` (`tests/harness/channelDelivery.test.mjs`). A connected kind needs a driver in `tests/unit/fixtures/channels/kindDrivers.ts`, and the crash and linking tests then run for it.

A stuck message shows in [`GET /orchestrations/queue/stats`](/docs/api/orchestrations/get-queue-stats): `queues` lists `channel_inbound`, `channel_turns`, `channel_deliveries`, `channel_erasures` and `channel_link_notices` with their depth, the age of the oldest item and the failures.

## Configuration

| Environment Variable | Required | Description |
| --- | --- | --- |
| `WHATSAPP_APP_SECRET` | For WhatsApp | The Meta app's secret, which signs its deliveries. Without it the deployment does not connect `whatsapp` |
| `WHATSAPP_VERIFY_TOKEN` | For WhatsApp | The verify token set on the Meta app's webhook. Without it Meta's check of the URL is refused |
| `WHATSAPP_APP_ID` | No | The Meta app's id, to exchange the `code` of an embedded signup |
| `WHATSAPP_GRAPH_URL` | No | The Graph API with its version. Default `https://graph.facebook.com/v25.0` |
| `NATURALI_ENGINE_BASE_URL` | For X | The public URL of the deployment, which X sends messages to. Without it the deployment does not connect `x` |
| `X_API_URL` | No | The X API. Default `https://api.x.com` |
| `CHANNEL_WORKER_DISABLED` | No | `true` keeps this process from handling channel messages and holding connections, for an API tier beside a worker fleet |
| `CHANNEL_WORKER_INTERVAL_MS` | No | How often each process looks for channel work it was not told of. Default `1000` |
| `DISCORD_API_URL` | No | The base URL of Discord's REST API, for a proxy of the deployment's own. Default `https://discord.com/api/v10` |
| `CHANNEL_DELIVERY_RETRY_BASE_MS` | No | The wait before the first resend of an answer; each further wait is four times the last. Default `1000` |
| `CHANNEL_PAUSED_TURN_TIMEOUT_MS` | No | How long a contact waits on a client's tool outputs before reading the error line. Default `600000` |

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

`agent_support` has `run_as: agent`. `config` and `credentials` are the [kind's own](#kinds).

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine create-channel \
  --project-id proj_ABC \
  --kind whatsapp \
  --config '{"phone_number_id": "106540352242922"}' \
  --credentials '{"access_token": "EAAG..."}' \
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
    config: { phone_number_id: '106540352242922' },
    credentials: { access_token: 'EAAG...' },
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
    "config": { "phone_number_id": "106540352242922" },
    "credentials": { "access_token": "EAAG..." },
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
