---
description: "Keep one subject under closed-loop control: decide by what was observed, act, confirm the effect, and record every decision."
---

import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';

# Supervisions

A Supervision keeps one subject under control: the stock of a product, a change waiting for approval, an invoice. Each event makes it decide, by a rule written as data, from what others [observed](./observations.md) and what it remembers. It never acts itself: it says what to do, and counts the action done only when somebody else observes the effect or a person settles it.

## Overview

Use a supervision when a wrong or repeated action costs, and when it must be possible to show later why each decision was taken. Use a [workflow](./workflows.md) when a task advances by what its executor returns.

- A **kind** is the rule: a state machine, its events, its roles and the observations it reads. A published version never changes.
- A **supervision** applies one version of a kind to one `subject`, with a `config` that says who has each role.
- Every decision is a **record**, chained to the one before by its digest.

> See the [Permissions Reference](../permissions.md) for the IAM action strings for this module.

## Data Model

### Supervision Kind

| Field | Type | Description |
| --- | --- | --- |
| `id` | string | The published version, prefixed with `sup_kd_` |
| `srn` | string | `srn:project/<project>/supervision_kind/<id>` |
| `project_id` | string | The project it belongs to |
| `key` | string | The name of the kind, the same in all its versions |
| `version` | integer | From the content, chosen by its author |
| `digest` | string | SHA-256 of the content, which every record names |
| `content` | object | The kind, in the format `kind/1`; absent from lists |
| `created_at` | string | When it was published |

### Supervision

| Field | Type | Description |
| --- | --- | --- |
| `id` | string | Public identifier prefixed with `sup_` |
| `srn` | string | `srn:project/<project>/supervision/<id>` |
| `project_id` | string | The project it belongs to |
| `kind` | object | `{ id, key, version, digest }` of the version it applies |
| `subject` | string | What it supervises, as its config names it, up to 512 characters |
| `config` | object | What the kind asks for, and who has each role; it never changes |
| `generation` | integer | How many decisions it recorded |
| `state` | string | Where it is in the state machine of its kind |
| `status` | string \| null | What the last decision said; `null` before the first |
| `open_action` | integer \| null | The generation that decided the action nobody has confirmed or settled |
| `memory` | object | What the kind remembers from one decision to the next |
| `head` | string | The digest of the last record |
| `next_wake_at` | string \| null | When its next deadline falls |
| `created_at` | string | When it was created |
| `last_evaluated_at` | string | When it last decided |
| `closed_at` | string \| null | When it was closed |

### Action Stop

| Field | Type | Description |
| --- | --- | --- |
| `id` | string | Public identifier prefixed with `act_st_` |
| `srn` | string | `srn:project/<project>/action_stop/<id>` |
| `project_id` | string | The project whose actions it stops |
| `reason` | string | Why, up to 1024 characters |
| `created_by`, `created_at` | object, string | [Who](#who-is-who) stopped, and when |
| `released_by`, `released_at` | object \| null, string \| null | The person who released it, and when |

## Key Concepts

### Publishing a kind

[`POST /api/v1/supervision-kinds`](/docs/api/supervisions/publish-supervision-kind) checks the whole kind before anyone uses it: a state nothing leaves, a rule that reads what it cannot, an action nobody confirms. `422 KIND_INVALID` lists every problem in `meta.problems`. Publishing the same content again answers the version already published (`200`); changing it takes the next `version` (`409 KIND_VERSION_EXISTS`).

### Creating a supervision

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine create-supervision \
  --project-id "$PROJECT_ID" \
  --kind '{"key":"four-eyes","version":1}' \
  --config "$(cat config.json)"
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data, error } = await naturaliEngine.supervisions.createSupervision({
  body: {
    project_id: PROJECT_ID,
    kind: { key: 'four-eyes', version: 1 },
    config,
  },
});
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST https://api.example.com/api/v1/supervisions \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{
    "project_id": "'"$PROJECT_ID"'",
    "kind": { "key": "four-eyes", "version": 1 },
    "config": '"$(cat config.json)"'
  }'
```

</TabItem>
</Tabs>

The config names the `subject` and binds each role of the kind to who has it, by the exact credential:

```json
{
  "subject": "repo:storefront",
  "n": 1,
  "ttl": 86400,
  "confirm_within": 3600,
  "roles": {
    "proposer": [{ "type": "user", "id": "user_ana" }],
    "approver": [{ "type": "user", "id": "user_bia" }],
    "executor": [{ "type": "service", "id": "merger" }],
    "meter": [{ "type": "service", "id": "deploy-probe" }],
    "provisioner": [{ "type": "user", "id": "user_ops" }]
  }
}
```

Only a `provisioner` of the config creates it (`403 SUPERVISION_ROLE_FORBIDDEN`). One supervision of a kind is open per subject (`409 SUPERVISION_SUBJECT_TAKEN`), and at most 10,000 open ones read the same `subject` and `name` (`422 SUPERVISION_READERS_EXCEEDED`).

### Who is who

The IAM permission says who may call the route; the role says who may send an event. A role is held by the exact `{ type, id }` of a credential, and may take only a `kind` of principal, so a role for people refuses an OAuth token of the same person. [Who observed](./observations.md#who-observed) describes `type`, `id`, `kind` and `identity`, and [Who is behind a key](./api-keys.md#who-is-behind-a-key) how a key becomes a service.

In a kind that acts, whoever observes what it reads neither acts nor arranges, and whoever arranges neither executes nor proposes unattended. The roles are compared by who can act as each, so two keys of one person, or of one service, do not pass for two, and a service's key counts as its owner too: `422 SUPERVISION_ROLE_OVERLAP`, with the roles in `meta.roles`.

The check knows the users, the keys and the services of the deployment, and nothing beyond them:

- `{ "type": "service" }` is the service alone, not the owner of its key. An administrator who names the service vouches that somebody else runs it.
- A principal only a [trusted issuer](./api-keys.md#who-is-behind-a-key) knows is taken by its `id`. Two ids of one person there are two, so the issuer must name each person by one.

### Sending an event

[`POST /api/v1/supervisions/{supervision_id}/events`](/docs/api/supervisions/submit-supervision-event) sends an event the kind declares:

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine submit-supervision-event \
  --supervision-id "$SUPERVISION_ID" \
  --expected-generation 0 \
  --event '{"id":"change-42","type":"propose","input":{"change":"9f2c1e7"}}'
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data, error } =
  await naturaliEngine.supervisions.submitSupervisionEvent({
    path: { supervision_id: SUPERVISION_ID },
    body: {
      expected_generation: 0,
      event: {
        id: 'change-42',
        type: 'propose',
        input: { change: '9f2c1e7' },
      },
    },
  });
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST "https://api.example.com/api/v1/supervisions/$SUPERVISION_ID/events" \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{
    "expected_generation": 0,
    "event": {
      "id": "change-42",
      "type": "propose",
      "input": { "change": "9f2c1e7" }
    }
  }'
```

</TabItem>
</Tabs>

It answers the record: `record.record.decision` has the `status` and the `reason`, `record.event` what was sent, and `record.action` what to do when the decision is to act.

- **Retrying is safe.** The same `event.id` with the same request answers the decision already recorded, with `replayed: true`. With another request, or from another credential, it is `409 SUPERVISION_EVENT_REUSED`.
- **Nobody decides on what already changed.** `expected_generation` is the `generation` you read. If the state or the memory changed after it, the event is `409 SUPERVISION_STALE`; decisions that changed neither do not count.
- **Nobody waits.** One event is decided at a time. While another is, yours is `409 SUPERVISION_BUSY`: send the same one after `meta.retry_after_ms`.
- **What cannot be decided is recorded.** When the data makes the rule impossible to evaluate, the decision is `CONTROL_INVALID` with its `reason`, and the state and the memory stay as they were.

No refusal leaves a record.

### Closing

An event of `type` `close` ends a supervision, sent by a provisioner. It is a record like any other. A supervision with an open action is not closed (`409 SUPERVISION_INTERVENTION_OPEN`): confirm or settle the action first. A closed one takes no other event, and its subject is free for another.

### Stopping every action

[`POST /api/v1/action-stops`](/docs/api/supervisions/create-action-stop) stops every new action of the project. Once it answers, no decision acts: what would have is recorded as `HELD`, with the stop. Supervisions keep deciding, so deadlines still run out and people are still called. What an executor already started is not undone.

Several stops may be active, and one is enough to hold. Anyone with the permission stops; only a person signed in as themselves [releases](/docs/api/supervisions/release-action-stop) one (`403 SUPERVISION_ROLE_FORBIDDEN`).

### Events

`supervisions.decided` fires for every record. Its `data` is a notice: `id`, `project_id`, `generation`, `digest` and `status`, never the input or the action. It may arrive late or twice, so it is never an order: read the supervision before acting on it.

### Deleting

There is no route that deletes a supervision, a record, a kind or a stop. Deleting the project removes them only with `force=true`.

## Access Rules

- A supervision, a kind and a stop are `srn:project/<project>/supervision/<id>`, `…/supervision_kind/<id>` and `…/action_stop/<id>`.
- Whoever may read a supervision reads its config and its memory.
