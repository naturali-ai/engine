---
description: "Record what somebody measured, in order, with who measured it and when, and never edit it."
---

import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';

# Observations

An Observation is one reading of something outside naturali engine: the stock of a product, the status a deploy reports, the score of a test run. It says what was measured, when, and by whom, and is never edited or deleted.

## Overview

Use observations when a later decision must be able to show what was known at the time. Each names a `subject` (what was measured), a `name` (which of its properties) and a `value`. The observer is the caller's own credential, never a field of the request, so nobody records a reading in another's name.

> See the [Permissions Reference](../permissions.md) for the IAM action strings for this module.

## Data Model

### Observation

| Field | Type | Description |
| --- | --- | --- |
| `id` | string | Public identifier prefixed with `obs_` |
| `srn` | string | `srn:project/<project>/observation/<id>` |
| `project_id` | string | The project it belongs to |
| `stream_id` | string | The [stream](#streams) it is in, prefixed with `obs_str_` |
| `stream_seq` | integer | Its place in the stream, from `1`, with no gaps |
| `subject` | string | What was measured, by a name of your own, up to 512 characters |
| `name` | string | Which property was measured: 1–128 of `a-z 0-9 . -`, starting with a letter |
| `revision` | string \| null | Which version of the subject was measured, such as a commit |
| `value` | any | What was measured; `null` is a [confirmed absence](#values) |
| `observed_at` | string | When it was measured, by the observer's clock |
| `recorded_at` | string | When it was recorded, by the database's clock |
| `valid_until` | string \| null | From when it stops being evidence; `null` does not expire |
| `causation` | string \| null | What made the subject change, as the subject reports it |
| `withdraws` | string \| null | The reading this one [takes back](#withdrawing); `null` on a reading |
| `withdrawn_by` | string \| null | The observation that took this one back |
| `observer` | object | `{ type, id, kind, identity }`; see [Who observed](#who-observed) |
| `value_commitment` | string | A salted SHA-256 of what the observation says and its place in the stream |
| `content_redacted_at` | string \| null | When its content was [erased](#deleting); `null` while it is here |
| `content_redacted_by_principal_type`, `content_redacted_by_principal_id`, `content_redacted_by_acts_for` | string \| null, string \| null, object \| null | The [principal](./audit-log.md#principals) that erased it, and whom it [acts for](./audit-log.md#acting-for-a-principal) |

`subject`, `revision`, `value`, `causation` and `observer` are `null` once erased.

## Key Concepts

### Recording a reading

Record a value again only when you measured it again. A value repeated under a new `observed_at` is a new reading, and nothing tells a frozen meter from a world that stands still. When you cannot measure, record nothing, and give each reading a `valid_until` so the last one stops being evidence.

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine create-observation \
  --project-id "$PROJECT_ID" \
  --subject "sku:cafe-500g" \
  --name "stock.on-hand" \
  --value 42 \
  --observed-at "2026-12-24T12:00:00Z"
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data, error } = await naturaliEngine.observations.createObservation({
  body: {
    project_id: PROJECT_ID,
    subject: 'sku:cafe-500g',
    name: 'stock.on-hand',
    value: 42,
    observed_at: '2026-12-24T12:00:00Z',
  },
});
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST https://api.example.com/api/v1/observations \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{
    "project_id": "'"$PROJECT_ID"'",
    "subject": "sku:cafe-500g",
    "name": "stock.on-hand",
    "value": 42,
    "observed_at": "2026-12-24T12:00:00Z"
  }'
```

</TabItem>
</Tabs>

### Streams

The readings of one `subject` and `name` by one observer form a **stream**, ordered by `stream_seq`. They are recorded in the order they were measured: an `observed_at` before the one of the last reading that stands is `409 OBSERVATION_OUT_OF_ORDER`, and two of the same instant are both kept, in the order they arrived. They are written one at a time: one that waits more than 250 ms for the others is `409 OBSERVATION_BUSY` and is not recorded, so send it again after `meta.retry_after_ms`. A [withdrawn](#withdrawing) reading does not stand, and orders nothing. Two observers never share a stream, so one never delays the other and their readings can be compared.

`observed_at` may be at most 5 seconds after the server's clock (`400 OBSERVATION_FUTURE`). It is the time of measuring, not of sending: a reading that waited in a queue keeps its own, and one from a clock ahead takes the time it was recorded.

### Values

`value` is any JSON of at most 16 KiB and 62 levels of nesting, and a list in it has at most 256 items. `null` records a confirmed absence: somebody looked, and there is nothing. Text holding a null character or half of a surrogate pair is `400 VALIDATION_FAILED`.

### Who observed

| Field | Description |
| --- | --- |
| `type`, `id` | The credential: `user` or `api_key`, or the resource whose own grant ran the work, such as a `trigger`; `service` and its name for a [service's key](./api-keys.md#who-is-behind-a-key) |
| `kind` | `human` for a person signed in with their password; `service` for a service's key; `agent` for every other credential, whoever owns it. A [trusted issuer](./api-keys.md#who-is-behind-a-key) says the kind of who it names |
| `identity` | Who that is whichever credential they use: a key's is its owner's `user_…`, or `service:<name>` |

Streams follow `identity`, so a person's own key continues the stream they started signed in, and may [withdraw](#withdrawing) its last reading. A [supervision](./supervisions.md#who-is-who) that names one of these credentials takes the last reading made by that one. An [IAM token](./iam.md) observes as the key that minted it, whatever principal it names, unless the key is a [trusted issuer](./api-keys.md#who-is-behind-a-key).

### Withdrawing

A wrong reading is taken back by another observation with `withdraws` naming it. A withdrawal takes `subject`, `name` and `observed_at`, and no `value`, `revision`, `valid_until` or `causation`. Its `observed_at` is when the reading was found wrong, never before the reading. Only the last reading of a stream that stands can be withdrawn (`409 OBSERVATION_WITHDRAW_INVALID`), so several are taken back from the last to the first, and only by who made it (`403 OBSERVATION_WITHDRAW_FORBIDDEN`). The withdrawn reading stays readable, with `withdrawn_by`. Once a reading by the credential a [supervision](./supervisions.md#who-is-who) names is withdrawn, the supervision has none from that stream, or none of the `revision` it asks for, until that credential records another. A reading by another credential of the same person hides nothing, so taking it back changes nothing for the supervision. To take back a reading that later ones of your other credentials follow, withdraw those first, or record a new one with the credential that observes. To correct a value, withdraw the reading and record another, measured before or after the wrong one.

### Retrying

An `Idempotency-Key` header (or `idempotency_key` in the body) makes a retry safe: the same key and the same request, sent by the same credential, answer the observation already recorded (`200`), even after later readings. The key belongs to the observer's `identity`, so with another request, or through another of their credentials, it is `409 IDEMPOTENCY_KEY_REUSED`. The request is compared by its meaning, so one instant written in two UTC offsets is the same. See [Idempotency](../advanced/idempotency.md).

### Listing

[`GET /api/v1/observations`](/docs/api/observations/list-observations) returns the last recorded first. `subject`, `name`, `revision` and `observer` (an `identity`) match exactly, and `from` and `to` keep what was recorded between them, both included.

### Events

`observations.recorded` fires for every observation, a withdrawal included. Its `data` is a notice: `id`, `project_id`, `stream_id`, `stream_seq`, `withdraws`, `value_commitment` and `observer_commitment`, never the value, the subject or who observed. Read the observation for those.

### Deleting

There is no route that edits or deletes an observation. [`POST /api/v1/supervision-purges`](/docs/api/supervisions/create-supervision-purge) [erases](./supervisions.md#erasing-content) the content of every observation of a subject: each stays, with its place in the stream and its digests, and no `subject` finds it. The next reading of that subject begins a new stream, and one sent again with the key of an erased one is recorded as new. The project's [retention window](./supervisions.md#retention) erases the same way, once a day, an observation recorded before it that nobody will read: the same observer recorded a later one of the same stream and `revision`, also before the window, or no supervision has its subject and name to read, those already erased aside. A withdrawal goes with what it withdrew. Deleting the project removes its observations only with `force=true`, and not under a [legal hold](./supervisions.md#keeping-content-under-a-legal-hold); while it is being deleted, recording one is `404 RESOURCE_NOT_FOUND`.

## Access Rules

- An observation is `srn:project/<project>/observation/<id>`.
- Whoever may read an observation reads its value and its observer.
