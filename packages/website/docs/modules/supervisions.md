---
description: 'Keep one subject under closed-loop control: decide by what was observed, act, confirm the effect, and record every decision.'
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

| Field        | Type    | Description                                         |
| ------------ | ------- | --------------------------------------------------- |
| `id`         | string  | The published version, prefixed with `sup_kd_`      |
| `srn`        | string  | `srn:project/<project>/supervision_kind/<id>`       |
| `project_id` | string  | The project it belongs to                           |
| `key`        | string  | The name of the kind, the same in all its versions  |
| `version`    | integer | From the content, chosen by its author              |
| `digest`     | string  | SHA-256 of the content, which every record names    |
| `content`    | object  | The kind, in the format `kind/1`; absent from lists |
| `created_at` | string  | When it was published                               |

### Supervision

| Field                                                                                                    | Type                                           | Description                                                                                                                                  |
| -------------------------------------------------------------------------------------------------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                                                                                                     | string                                         | Public identifier prefixed with `sup_`                                                                                                       |
| `srn`                                                                                                    | string                                         | `srn:project/<project>/supervision/<id>`                                                                                                     |
| `project_id`                                                                                             | string                                         | The project it belongs to                                                                                                                    |
| `kind`                                                                                                   | object                                         | `{ id, key, version, digest }` of the version it applies                                                                                     |
| `subject`                                                                                                | string                                         | What it supervises, as its config names it, up to 512 characters                                                                             |
| `config`                                                                                                 | object                                         | What the kind asks for, and who has each role; it never changes                                                                              |
| `generation`                                                                                             | integer                                        | How many decisions it recorded                                                                                                               |
| `state`                                                                                                  | string                                         | Where it is in the state machine of its kind                                                                                                 |
| `status`                                                                                                 | string \| null                                 | What the last decision said; `null` before the first                                                                                         |
| `open_action`                                                                                            | integer \| null                                | The generation that decided the action nobody has confirmed or settled                                                                       |
| `pending_action`                                                                                         | object \| null                                 | The action [to be done now](#doing-the-action): `{ generation, action, until }`                                                              |
| `suspended_action`                                                                                       | object \| null                                 | The open action that [must not be done](#when-an-action-is-suspended), because of a stop or a pause: `{ generation, action, until, reason }` |
| `needs_person`                                                                                           | object \| null                                 | Why it [waits for a person](#calling-a-person): `{ reason, since }`                                                                          |
| `memory`                                                                                                 | object                                         | What the kind remembers from one decision to the next                                                                                        |
| `head`                                                                                                   | string                                         | The digest of the last record                                                                                                                |
| `next_wake_at`                                                                                           | string \| null                                 | When time alone may next change what it decides; `null` for never                                                                            |
| `created_at`                                                                                             | string                                         | When it was created                                                                                                                          |
| `last_evaluated_at`                                                                                      | string                                         | When it last decided                                                                                                                         |
| `closed_at`                                                                                              | string \| null                                 | When it was closed                                                                                                                           |
| `content_redacted_at`                                                                                    | string \| null                                 | When its content was [erased](#erasing-content); `null` while it is here                                                                     |
| `content_redacted_by_principal_type`, `content_redacted_by_principal_id`, `content_redacted_by_acts_for` | string \| null, string \| null, object \| null | The [principal](./audit-log.md#principals) that erased it, and whom it [acts for](./audit-log.md#acting-for-a-principal)                     |

`subject`, `config`, `state` and `memory` are `null` once erased.

### Action Stop

| Field                        | Type                           | Description                                                                                         |
| ---------------------------- | ------------------------------ | --------------------------------------------------------------------------------------------------- |
| `id`                         | string                         | Public identifier prefixed with `act_st_`                                                           |
| `srn`                        | string                         | `srn:project/<project>/action_stop/<id>`                                                            |
| `project_id`                 | string                         | The project whose actions it stops                                                                  |
| `reason`                     | string                         | Why, up to 1024 characters. A null character or half of a surrogate pair is `400 VALIDATION_FAILED` |
| `created_by`, `created_at`   | object, string                 | [Who](#who-is-who) stopped, and when                                                                |
| `released_by`, `released_at` | object \| null, string \| null | The person who released it, and when                                                                |

### Legal Hold

| Field                        | Type                           | Description                                                                                         |
| ---------------------------- | ------------------------------ | --------------------------------------------------------------------------------------------------- |
| `id`                         | string                         | Public identifier prefixed with `leg_hd_`                                                           |
| `srn`                        | string                         | `srn:project/<project>/legal_hold/<id>`                                                             |
| `project_id`                 | string                         | The project whose supervisions and observations it keeps                                            |
| `reason`                     | string                         | Why, up to 1024 characters. A null character or half of a surrogate pair is `400 VALIDATION_FAILED` |
| `created_by`, `created_at`   | object, string                 | [Who](#who-is-who) made it, and when                                                                |
| `released_by`, `released_at` | object \| null, string \| null | The person who released it, and when                                                                |

## Key Concepts

### Publishing a kind

[`POST /api/v1/supervision-kinds`](/docs/api/supervisions/publish-supervision-kind) checks the whole kind before anyone uses it: a state that may wait for ever, a rule that reads what it cannot, an action that no person can come to settle. `422 KIND_INVALID` lists up to 100 problems in `meta.problems`; solving them may show others, so publish until none is left. It does not say that the kind does what you want: an input that is always `missing`, or a clock that changes the memory every time and so records without end, is accepted. [Preview](#previewing-an-event) shows what each input reads. Publishing the same content again answers the version already published (`200`); changing it takes the next `version` (`409 KIND_VERSION_EXISTS`).

A kind is long: start from a complete one in [`packages/control/conformance/kinds`](https://github.com/naturali-ai/engine/tree/main/packages/control/conformance/kinds). The examples below use `four-eyes.json`, published first. The rules of the format are in the [README of `packages/control`](https://github.com/naturali-ai/engine/blob/main/packages/control/README.md).

The content names the `evaluator` it is decided by, and a server decides by one alone. Under a server of another, or of one that does not admit its content, a kind already published creates no supervision, and those it has take no event and no preview, not even `close`: `409 SUPERVISION_KIND_UNSUPPORTED`. The clock leaves them as they are. They are still read, listed and exported, and stay open, so the subject is taken for that `key`: publish the kind under another `key`, by the evaluator of this server, and supervise the subject by it.

### What a kind asks of its config

The `config` of a kind is a JSON Schema with the [keywords the format takes](https://github.com/naturali-ai/engine/blob/main/packages/control/README.md#kinds). It always requires `subject` and `roles`; the rest is what the rule needs to be told of each subject: a limit, a deadline, a target. Rules between values go in `config_invariants`, expressions that must all be true. `four-eyes` asks for at least one approval:

```json
{
  "config": {
    "type": "object",
    "additionalProperties": false,
    "required": ["subject", "roles", "n", "ttl", "confirm_within"],
    "properties": {
      "subject": { "type": "string" },
      "n": { "type": "integer" },
      "ttl": { "type": "integer", "minimum": 1 },
      "confirm_within": { "type": "integer", "minimum": 1 },
      "roles": {
        "type": "object",
        "required": ["proposer", "approver", "executor", "meter", "provisioner"]
      }
    }
  },
  "config_invariants": [{ ">=": [{ "var": "config.n" }, 1] }]
}
```

The config is checked once, when the supervision is created: against the schema and the invariants, that every role has at least one `{ type, id }`, and that the deadlines it gives can be counted. What does not fit is `422 SUPERVISION_CONFIG_INVALID`, with its place in `meta.problems`. A later check runs only once the ones before it pass, so correcting one problem may show another. It never changes afterwards: for another config, [close](#closing) the supervision and create another.

### What a kind reads

Each of the `inputs` of a kind, 16 at most, names the [observations](./observations.md) it takes. This one is the effect that `four-eyes` waits for:

```json
{
  "name": "effect",
  "observation": {
    "subject": { "var": "config.subject" },
    "name": "change.applied"
  },
  "observer": "meter",
  "since": "last_action",
  "causation": true,
  "pick": "latest",
  "value": {
    "type": "object",
    "required": ["applied"],
    "properties": { "applied": { "type": "boolean" } }
  }
}
```

`value` is the JSON Schema of what the input reads, and a rule reads under `inputs.<name>.value` only the paths it declares. A reading that does not match is `invalid`: it has no value, and `on_missing` decides.

For each decision, a reading is chosen in this order:

1. **Which readings.** Those with the `subject`, the `name` and, where the input gives one, the `revision`, made by a credential that holds the `observer` role.
2. **The last of each [stream](./observations.md#streams).** An earlier one never stands in for it, even when the last is withdrawn or expired. With a `revision`, it is the last of that revision.
3. **Whether it counts.** It was recorded after the supervision was created or, by `since`, came after the `last_action` or the `last_settle`. With `causation`, it also names that action as its cause.
4. **One, or all.** `latest` takes the one observed last among the streams, less those withdrawn. `all` gives the rule the last of every stream.

With `latest`, the rule reads the `status` of the input, and its `value` only while that is `ok`. It is `missing` when no reading is left, and `expired` from the `valid_until` of the reading, or once the reading is older than the `max_age` of the input, a number of seconds that may come from the config. With `all`, the `value` is the list, each reading with a `status` of its own, a withdrawn one included; the input is `ok` if one of them is, and `missing` if the list is empty.

An event lists in `needs` the inputs it cannot decide without, and `on_missing` says what it decides when one of them is not `ok`. One that cannot be read at all fails the decision, whatever the others say. [Preview](#previewing-an-event) shows what each input takes, and the [README of `packages/control`](https://github.com/naturali-ai/engine/blob/main/packages/control/README.md#supervisions) has the exact rules.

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

Only a `provisioner` of the config creates it (`403 SUPERVISION_ROLE_FORBIDDEN`). One supervision of a kind is open per subject (`409 SUPERVISION_SUBJECT_TAKEN`).

It reads only what is recorded from its creation on. A reading its kind needs is measured and recorded again after you create it: one from before is `missing`, with no error.

### Declaring them in a formation

`supervision_kind` and `supervision` are [formation](./formations.md) resource types:

```yaml
parameters:
  Config: { type: string, no_echo: true }
resources:
  FourEyes:
    type: supervision_kind
    properties: { content: { format: kind/1, key: four-eyes, version: 1, ... } }
  Storefront:
    type: supervision
    depends_on: [FourEyes]
    properties:
      kind: { key: four-eyes, version: 1 }
      config: { param: Config }
```

- The formation keeps nothing of a config, so that [erasing](#erasing-content) the supervision leaves no copy of it there. The whole config is one `param`, of a `string` parameter with `no_echo: true` and neither `default` nor `use_previous_value`, whose value is the config as JSON text: `--parameter Config="$(cat config.json)"`. Anything else is `400 VALIDATION_FAILED`. Every deploy that declares the supervision sends it again, and a plan names its `config` as changed.
- A deploy whose supervision is refused, by its kind or by [admission](./iam.md#admission), records the `code` alone: whatever else it says may quote the config. [`POST /api/v1/supervisions`](/docs/api/supervisions/create-supervision) with the same one says why.
- The content of a kind is compared as it is written, `null` included. An object in it whose one key is `ref`, `srn`, `param`, `sub` or `ref_attr`, with a text, is an [expression](./formations.md#ref-expressions), as anywhere in a template.
- Neither ever changes. Another content of a kind fails the deploy with `KIND_VERSION_EXISTS`: declare another resource, of another version. Another `kind` or `config` of a supervision fails it with `VALIDATION_FAILED`, and so does any config of one whose content was erased: remove the resource first. Another supervision of the same subject takes two deploys, since a deploy creates before it removes.
- Removing a kind leaves it published. Removing a supervision [closes](#closing) it, as whoever deploys, and one already closed counts as gone. The config must therefore give the role of `provisioner` to whoever creates the formation and to whoever changes or deletes it. An open action, or a deployer without the role, is a [blocker](./formations.md#removing-a-resource-whose-delete-is-refused) that a plan and a teardown name before anything goes.

### Who is who

The IAM permission says who may call the route; the role says who may send an event. A role is held by the exact `{ type, id }` of a credential, and may take only a `kind` of principal, so a role for people refuses an OAuth token of the same person. [Who observed](./observations.md#who-observed) describes `type`, `id`, `kind` and `identity`, and [Who is behind a key](./api-keys.md#who-is-behind-a-key) how a key becomes a service.

In a kind with an `executor`, whoever observes what it reads neither acts nor arranges, and whoever arranges neither executes nor proposes unattended. The roles are compared by who can act as each, so two keys of one person, or of one service, do not pass for two, and a service's key counts as its owner too: `422 SUPERVISION_ROLE_OVERLAP`, with the roles in `meta.roles`. One credential in two such roles is already `422 SUPERVISION_CONFIG_INVALID`.

The check knows the users, the keys and the services of the deployment, and nothing beyond them:

- `{ "type": "service" }` is the service alone, not the owner of its key. An administrator who names the service vouches that somebody else runs it.
- A principal only a [trusted issuer](./api-keys.md#who-is-behind-a-key) knows is taken by its `id`. Two ids of one person there are two, so the issuer must name each person by one.
- A resource that acts under its own grant, such as a trigger, is itself and nobody else. Whoever may change it can act as it, so give that permission to nobody who holds another of the roles.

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

It answers the record: `record.record.decision` has the `status`, the `reason` and the `meaning` of the state, `record.event` the `id` and the `input` sent and who sent them, and `record.action` what to do when the decision is to act.

- **Retrying is safe.** The same `event.id` with the same request answers the decision already recorded, with `replayed: true`. With another request, or from another credential, it is `409 SUPERVISION_EVENT_REUSED`.
- **A `200` is a decision, not a yes.** From the deadline of the state on, the deadline decides, unless evidence confirms first, and your event does not count; only `close` still does. Read the `status` and the `reason`. Nothing is queued: to ask again, after a `HELD` or a kind that is busy with something else, send an event with a new `id`.
- **Nobody decides on what already changed.** `expected_generation` is the `generation` you read. If the state or the memory changed after it, the event is `409 SUPERVISION_STALE`; decisions that changed neither do not count, unless [retention](#retention) erased the one after it. So an event sent again as it was, after its record was erased, is refused. With the `generation` it has now, it is a new event: whether the first was decided is no longer known.
- **Nobody waits.** One event is decided at a time. While another is, or while a [stop](#stopping-every-action) or a pause is being made, yours is `409 SUPERVISION_BUSY`: send the same one after `meta.retry_after_ms`.
- **Time never goes back.** While the clock of the database is before the last decision, an event and a preview are `409 SUPERVISION_CLOCK_REGRESSED`: send the same one again once it is past `meta.last_evaluated_at`.
- **What cannot be decided is recorded.** When the data makes the rule impossible to evaluate, the decision is `CONTROL_INVALID` with its `reason`, and the state and the memory stay as they were.

No refusal leaves a record.

### Previewing an event

[`POST /api/v1/supervisions/{supervision_id}/preview`](/docs/api/supervisions/preview-supervision-event) answers what an event of yours would decide now: the `decision`, the `action`, the `memory` it would leave and the observations it would read, by id and never by value. The event has no `id`, and nothing is recorded. It takes the role the event takes, and another permission. A preview is no promise: the event decides again, by what was observed until then.

### Deciding without anybody asking

Every kind says what each state decides at the event `tick`, the clock. The server sends it, and nobody else may, within seconds of any of these:

| What happened                                                                                             | `record.event.cause` in [the records](/docs/api/supervisions/list-supervision-records) |
| --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `next_wake_at` came: it was just created, a deadline passed, or something recorded expired                | `due`, the time it was for                                                             |
| Whom a role lets observe it recorded, or withdrew, an observation under a subject and name the kind reads | `streams`, the first of those that moved                                               |
| The last stop was released, or the project resumed, and it had held what the clock would do               | `released`                                                                             |

- **Nothing is lost.** Each is a state of the supervision and not a message, so it lasts until the clock decides. A server that stops, a wake that fails and an event of a person in between all leave it there, and several servers record one decision.
- **It does not repeat what failed.** After a `CONTROL_INVALID` it decides again when one of these happens, not before.
- **It decides what is, not what was.** Between two decisions only the last reading of each stream counts. Record what must not be missed as the state it leads to.
- **Nobody else wakes it.** What an identity with no role to observe records under the same subject and name changes nothing.

`?due=true` lists the supervisions for which one of these happened and the clock has not decided yet, and `?due=false` the others. It asks what the server itself asks when it looks, so one that just came due is there for a moment, and one that stays is late. Where time is the cause, `next_wake_at` says since when.

- A stop or a pause takes none out: the clock goes on deciding under it. What it held is due once the last stop is released and the project resumes, not before.
- With `SUPERVISION_CLOCK_DISABLED` in every process, all that comes due stays in the list.
- A closed supervision is never due.

[Configuration](#configuration) says how often the server looks, and what to alarm on.

### Doing the action

Who executes works from `pending_action`, never from a notice or from an old record. This lists what is to be done:

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine list-supervisions --project-id "$PROJECT_ID" --pending-action true
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data, error } = await naturaliEngine.supervisions.listSupervisions({
  query: { project_id: PROJECT_ID, pending_action: true },
});
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl "https://api.example.com/api/v1/supervisions?project_id=$PROJECT_ID&pending_action=true" \
  -H "Authorization: Bearer <token>"
```

</TabItem>
</Tabs>

The kind's rule that orders an action says how long it may be done, such as for as long as the reading it rests on holds; `until` is that time, and never later than the deadline of the state. The supervision waits for the effect to that deadline all the same.

`pending_action` is there only while the action may still be done. It goes when the effect is confirmed, a person settles it, the supervision changes state, `until` passes, or a [stop](#stopping-every-action) is made after it was decided, and releasing the stop brings none back. A [pause of the project](./projects.md#pausing-a-project) hides it, and the resume shows it again if it may still be done. What a stop or a pause took from it is in [`suspended_action`](#when-an-action-is-suspended).

1. Read the supervision right before you write, and do only what `pending_action` says.
2. Start only what you end before `until`: give the write a time limit, and leave a margin for the difference between your clock and the server's. After `until` a person may settle it, and another action may follow.
3. Do each `(id, generation)` once, and let the target refuse a `generation` lower than the last it saw.
4. Somebody else, bound to the observer role of the kind's input, records the effect under the `subject` and `name` it reads. Where the input asks for the cause, `causation` is `supervision:<id>:<generation>`, and the observer is a person or a [service's key](./api-keys.md#who-is-behind-a-key), not an ordinary key. A reading from anyone else is recorded and does not count, nor hides the observer's, even from another credential of the same person.

To settle is to send, as a person, the event the kind declares for it, with `input.outcome` `done` or `cancelled`. The deadline ends no action: the kind's `timeout` decides then, and [calls a person](#calling-a-person) if its status says so, but the action stays open until it is confirmed or settled. A kind may take the settle only from there on, as `four-eyes` does. Whoever settles sooner, or resolves what stopped an action before its `until`, first makes sure that nothing is still being written.

### Being told of a decision

A [webhook](./webhooks.md) on `supervisions.decided` tells an executor to look, sooner than its next look at the list:

```json
{
  "project_id": "proj_ABC",
  "name": "executor",
  "url": "https://example.com/supervisions",
  "events": ["supervisions.decided"],
  "event_resources": ["srn:project/proj_ABC/supervision/*"],
  "policy_ids": ["pol_ABC"]
}
```

Its policy allows `supervisions:GetSupervision`. The body is the [event envelope](./webhooks.md#event-payload), with the [notice](#events) in `data`. It is stored with the decision, so the supervision already shows the decision when the notice arrives.

1. [Verify the signature](./webhooks.md#secret-and-signature-verification) and answer at once.
2. Read the supervision `data.id`. With no `pending_action`, there is nothing to do.
3. Do `pending_action` as [above](#doing-the-action), unless you already took its `(id, generation)`. Keep that pair where the write itself is recorded.

Use the `generation` of `pending_action`, not the one of the notice. The notice has the generation of a decision, and later decisions that keep the action open send notices of their own: dropping repeats by the event's `id` would let the same action through twice.

Notices may repeat, arrive out of order or, after the [last attempt](./webhooks.md#delivery-durability), not arrive. So the executor also lists `?pending_action=true` from time to time.

### When an action is suspended

`suspended_action` has the open action that a stop or a pause keeps from being done, until it is confirmed or settled, the supervision changes state, or `until` passes. Never do it, and stop what you can of one already started. `?suspended_action=true` lists them. An action is in `pending_action` or in `suspended_action`, never in both.

| `reason`  | Why                                                                               | What comes next                                                                                                                                                     |
| --------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stopped` | A stop was made after the action was decided, whether or not it is released since | It is over for good. The action stays open: find out whether any of it was done, and let the effect be observed or a person settle it, as soon as the kind takes it |
| `paused`  | The project is paused                                                             | The resume makes it pending again, if it comes before `until`. A stop made meanwhile makes it `stopped`                                                             |

Neither moves `until` or the deadline: from `until` on, `suspended_action` is `null`, `open_action` still names the action, and the kind's `timeout` decides when its time comes. What a stop or a pause held before it was decided was never an action: its record is `HELD`, and it is not here.

### Calling a person

`needs_person` says why a supervision waits for somebody, so that nobody depends on having seen a notice. `?needs_person=true` lists them.

| Why                                                                       | Since                       | Until                                                                     |
| ------------------------------------------------------------------------- | --------------------------- | ------------------------------------------------------------------------- |
| It is in a state whose `meaning` is `calls`                               | The decision that led there | It leaves that state, or is closed                                        |
| The clock can decide nothing from the data (`CONTROL_INVALID`)            | The first time in a row     | The clock decides again                                                   |
| A stop, or a pause of the project, holds what the clock would do (`HELD`) | The first time in a row     | The clock decides again, once the stop is released or the project resumes |

A server that is down calls nobody: [watch it from outside](#configuration).

When more than one holds, `needs_person` gives the state's. The kind gives each of its states its `meaning`: `calls`, `rests` or `waits`. No decision that stays in a state that calls ends the call: a person's event answers it by leading to another. An action that a person's event asked for, and a stop held, calls nobody: its sender has the answer.

### Closing

An event of `type` `close` ends a supervision, sent by a provisioner. It is a record like any other. A supervision with an open action is not closed (`409 SUPERVISION_ACTION_OPEN`): confirm or settle the action first. A closed one takes no other event and no preview (`409 SUPERVISION_CLOSED`), and its subject is free for another.

### Stopping every action

[`POST /api/v1/action-stops`](/docs/api/supervisions/create-action-stop) stops every action of the project. An action already decided leaves `pending_action` at once and for good, is [suspended](#when-an-action-is-suspended) until its `until`, and stays open until it is confirmed or settled, even past its deadline. What an executor already started is not undone. The answer waits for the decisions under way: after it none acts, and what would have is recorded as `HELD`, with the stop. Supervisions keep deciding, so deadlines still run out and people are still called.

[Pausing the project](./projects.md#pausing-a-project) holds every new action the same way, and the record names the project as its `stop`. Use the pause for work that is to go on later, and the stop when an action already decided must not be done.

Several stops may be active, and one is enough to hold. Anyone with the permission stops; only a principal of `kind` `human` [releases](/docs/api/supervisions/release-action-stop) one (`403 SUPERVISION_ROLE_FORBIDDEN`).

An error or a lost answer does not say that nothing was stopped: send the stop again. An `Idempotency-Key` header (or `idempotency_key` in the body) makes that safe: the same key and the same `reason`, sent by the same credential, answer the stop already made (`200`), even one released since, and make no other. So look at `released_at`: to stop again, use a new key. The key belongs to the caller's `identity`, so two people may stop under the same one; with another `reason`, or through another of their credentials, it is `409 IDEMPOTENCY_KEY_REUSED`. See [Idempotency](../advanced/idempotency.md).

### Erasing content

[`DELETE /api/v1/supervisions/{supervision_id}/content`](/docs/api/supervisions/purge-supervision-content) erases for good what a closed supervision keeps in clear: its subject, config, creator and memory, and of each record the event's `id` and input, who sent it, the action and the memory. The supervision and its records stay, with `content_redacted_at`, and the `record` of each stays whole, since its digest proves the decision. It has salted digests in place of what was erased, and the rest in clear: the type of the event, the decision with its state, reason and times, the inputs by name with the ids of their observations, and of each principal only its `kind`. So the state it was in can still be read there, and a time that the config set, such as a deadline, can be worked out. The [export](#reading-and-proving-the-history) says the `kind` of who created it. Doing it again changes nothing. While the supervision is open it is `409 SUPERVISION_OPEN`: [close](#closing) it first. One of a kind that this version cannot decide is erased while open, and ends there. The [observations](./observations.md) it read are resources of their own, and stay.

[`POST /api/v1/supervision-purges`](/docs/api/supervisions/create-supervision-purge) erases what the project keeps about a `subject`, all or nothing: every supervision of it, every other one that reads it, since its memory may have what was observed, and every observation of it. It is refused while one of those supervisions is open, and `meta.supervision_ids` names them.

What is erased is out of the database: no event, delivery or firing carries it. It is still in what left the database or never was in these resources:

- the files somebody [exported](#reading-and-proving-the-history), and the backups of the database
- the [traces](./traces.md) of the agents that read or sent it, which have a [purge](./traces.md#content-purge) of their own
- the runs of [orchestrations](./orchestrations.md) that read or sent it, which keep the input and output of each node
- the [audit log](./audit-log.md)
- the `reason` of a stop or of a hold, the text of a kind, a formation that says it anywhere but in the config of a supervision, and an observation of another subject whose value names this one

### Retention

The [`trace_content_retention_days`](./projects.md) of the project erase, once a day, what is older than that many days:

- of a supervision closed before the window, everything, as a request to erase its content does
- of any other, the content of its first records, up to the first one decided within the window. Its last record stays, and so do an action that may still be done and every record after it. The subject, config, state and memory stay too, so it goes on deciding
- of the [observations](./observations.md#deleting), those nobody will read

What is erased has `content_redacted_by_principal_id: "retention_sweep"`. Only a supervision erased whole emits `supervisions.content_purged`. While a legal hold of the project is active, nothing of this is erased; the first sweep after its release erases it.

### Keeping content under a legal hold

[`POST /api/v1/legal-holds`](/docs/api/supervisions/create-legal-hold) keeps what the supervisions and observations of the project have. While a hold is active, erasing any of it and [deleting the project](./projects.md#deletion), with `force=true` too, are `409 LEGAL_HOLD_ACTIVE`. Once the hold is answered, an erasure either ended before it or is refused. It does not reach the traces of agents, which go by their own purge and retention.

Each request makes another hold, and one active is enough: after a lost answer, list the holds and release the one too many. Anyone with the permission makes one; only a principal of `kind` `human` [releases](/docs/api/supervisions/release-legal-hold) it (`403 SUPERVISION_ROLE_FORBIDDEN`).

### Reading and proving the history

[`GET /api/v1/supervisions/{supervision_id}/records`](/docs/api/supervisions/list-supervision-records) returns the records in the order they were decided. `after` skips up to a `generation`, so a reader goes on from the last one it has.

[`GET /api/v1/supervisions/{supervision_id}/audit`](/docs/api/supervisions/audit-supervision) takes every decision again, from the recorded evidence and by the same rule. `verified` is `true` when all gave the same; `diverged` names the first record that does not hold, or has the `reason` `supervision` when every decision holds and the supervision is not what its records add up to: its state, its `next_wake_at` or another field was changed by something other than an event. An `at` of `0` is the opening: its config gives who created it no role to, or the supervision names another creator than the one it was opened by. Where content was [erased](#erasing-content), of the supervision, of some of its [records](#retention) or of an observation they read, `unverifiable` names each generation, `0` for the opening: the chain of digests is checked, those decisions cannot be taken again, and `verified` is `false` with `diverged` `null`. With the `reason` `kind` nothing was checked: this version refuses the kind or its config, which alone does not mean that anything was changed. The audit proves that the rule gives these decisions for this evidence, not that the evidence is true. Nor does it know of records that were removed from the end together with the supervision's own state: keep the `head` somewhere else, or the `digest` of each `supervisions.decided`, and compare. It reads the whole history in one request: export a long one.

[`GET /api/v1/supervisions/{supervision_id}/export`](/docs/api/supervisions/export-supervision) streams all that an audit needs, as NDJSON: a header, then one record a line. Erased content is not in it. The header has the `config` and its `config_salt`, and the `config_commitment` that they must give, a salted digest that every record repeats. Whoever keeps the file proves the decisions later without this server, with the audit in `packages/control` of the engine's repository, in a version that accepts the kind and its config.

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine export-supervision --supervision-id "$SUPERVISION_ID" > supervision.ndjson
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data, error } = await naturaliEngine.supervisions.exportSupervision({
  path: { supervision_id: SUPERVISION_ID },
});
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl "https://api.example.com/api/v1/supervisions/$SUPERVISION_ID/export" \
  -H "Authorization: Bearer <token>" > supervision.ndjson
```

</TabItem>
</Tabs>

Then, in the repository:

```bash
pnpm install && pnpm --filter @naturali/control build
node packages/control/dist/audit.mjs supervision.ndjson
```

With `after`, the export has the header of now and only the records that came later. Put them after the ones you kept, under the new header:

```bash
{ head -n 1 new.ndjson; tail -n +2 kept.ndjson; tail -n +2 new.ndjson; } > supervision.ndjson
```

### Events

`supervisions.decided` fires for every record. Its `data` is a notice: `id`, `project_id`, `generation`, `digest` and `status`, never the input or the action. It may arrive late or twice, so it is never an order: [the action to be done](#doing-the-action) is in the supervision.

`action_stops.created` fires when a stop is made, and `action_stops.released` when it is released, each once: a retry that answers a stop already made, or already released, fires none. Their `data` is a notice: `id`, `project_id`, `created_at` and `released_at`, never the reason or who. Read the [stop](#action-stop) for those. Each is stored with what it announces, and a stop holds before its event arrives. To know whether actions may go on, list the stops and read the project: another stop, or a pause, may still hold.

`supervisions.content_purged` fires once for each supervision whose content is erased, with the `data` of `supervisions.decided` for its last record.

`legal_holds.created` and `legal_holds.released` fire when a hold is made and when it is released, each once, with the same notice as a stop's.

### Deleting

There is no route that deletes a supervision, a record, a kind, a stop or a legal hold. Deleting the project removes them only with `force=true`, and not while a [legal hold](#keeping-content-under-a-legal-hold) is active. To erase the content alone, see [Erasing content](#erasing-content).

## Configuration

| Variable                        | Default                     | Description                                                                                                                                                      |
| ------------------------------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SUPERVISION_CLOCK_INTERVAL_MS` | `5000`                      | How often a process looks for supervisions to wake, at most 500 a time. A look that takes longer delays the next, by a minute at most                            |
| `SUPERVISION_CLOCK_WORKERS`     | Half of `DATABASE_POOL_MAX` | How many a process decides at once. At most 4 are of one project, and projects take turns. Keep it below `DATABASE_POOL_MAX`, or requests may find no connection |
| `SUPERVISION_CLOCK_DISABLED`    | unset                       | `true` keeps this process from looking, and it says so once, with `"disabled":true`. At least one API process must look                                          |

Each process that looks prints one line a minute to standard output, or one a look if they are rarer:

```json
{
  "event": "supervision_clock",
  "woken": 12,
  "failed": 0,
  "slowest_ms": 9,
  "waiting": 0,
  "due": 12,
  "most_late_ms": 3100
}
```

| Alarm on                                                       | It means                                                                                                                                                                                                                    |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No such line for some minutes, or some looks if they are rarer | Nothing wakes, or the database does not answer. Raise it outside the server, so that it does not stop with it                                                                                                               |
| `failed` above 0                                               | Searches that failed, and supervisions the clock could not decide, or gave up after a minute without an answer from the database; standard error has the first ten since the last line, with the reason                     |
| `due`, `most_late_ms` or `waiting` that stays high             | What is due is not decided, and `?due=true` [lists it](#deciding-without-anybody-asking): there is more than the processes decide, or the same ones fail each time. What a pause held counts as late from its last decision |
| `slowest_ms` above 500                                         | The search itself is slow                                                                                                                                                                                                   |

## Access Rules

- A supervision, a kind, a stop and a legal hold are `srn:project/<project>/supervision/<id>`, `…/supervision_kind/<id>`, `…/action_stop/<id>` and `…/legal_hold/<id>`.
- A purge of a subject takes its own permission, `supervisions:CreateSupervisionPurge`, checked on the project: it reaches supervisions and observations that the caller may not read.
- Supervising takes no permission to erase, stop or hold. Grant whoever creates, feeds or answers supervisions none of `supervisions:PurgeSupervisionContent`, `CreateSupervisionPurge`, `CreateActionStop`, `ReleaseActionStop`, `CreateLegalHold` and `ReleaseLegalHold`, which `supervisions:*` includes: once a supervision is closed, whoever may purge erases it for good, with no role in it.
- Whoever may read a supervision reads its config, its memory and its pending or suspended action.
- Whoever may list its records reads what was sent, by whom, every action, and the memory after each. Whoever may export it reads, besides, its config and kind, every observation it had to choose from, even withdrawn, with the value and who made it, and the salts, with which a guessed value can be checked against a digest.
