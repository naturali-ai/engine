---
description: 'Put an end user or a group under a plan, and keep it in the state its payment gateway reports, one ordered event at a time.'
---

import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';

# Subscriptions

A Subscription puts an [actor](./actors.md) or an [actor group](./actor-groups.md) under a [plan](./plans.md), in the state its payment gateway last reported.

## Overview

A subscription belongs to a project and is identified by a public `id` prefixed with `sub_`. It is written only by events, so any gateway drives it: yours sends what happened, and the plan's quotas and policies for the new state apply to the subscriber's next check. It holds no price, card or payment provider.

> See the [Permissions Reference](../permissions.md) for the IAM action strings for this module.

## Data Model

| Field                  | Type           | Description                                                                       |
| ---------------------- | -------------- | --------------------------------------------------------------------------------- |
| `id`                   | string         | Public identifier prefixed with `sub_`                                            |
| `srn`                  | string         | `srn:project/<project>/subscription/<id>`                                         |
| `project_id`           | string         | The project whose plan it is                                                      |
| `plan_id`              | string         | The [plan](./plans.md) the subscriber is under                                    |
| `actor_id`             | string \| null | The subscriber, when it is an actor                                               |
| `actor_group_id`       | string \| null | The subscriber, when it is an actor group                                         |
| `external_reference`   | string         | The gateway's own id for it, unique in the project                                |
| `status`               | string         | What the gateway reports: `active`, `past_due`, `paused` or `ended`               |
| `plan_state`           | string         | The [state of the plan](#status-and-plan-state) it is under now                   |
| `past_due_since`       | string \| null | When it became past due; `null` in any other status                               |
| `current_period_start` | string \| null | When the period charged for began                                                 |
| `current_period_end`   | string \| null | When the period charged for ends; reaching it changes nothing until an event does |
| `last_event_at`        | string         | When the last event applied occurred                                              |
| `created_at`           | string         | ISO 8601 creation timestamp                                                       |
| `updated_at`           | string         | ISO 8601 last-updated timestamp                                                   |

## Key Concepts

### Events

[`POST /api/v1/subscriptions/events`](/docs/api/subscriptions/apply-subscription-event) is the only write. An event states the subscription whole: its subscriber, plan, status and period. What it leaves out is cleared. The first event of an `external_reference` creates the subscription.

Gateways send events twice and out of order, so each carries its own `event_id` and the time it occurred, `occurred_at`. The answer's `outcome` says what it did:

| `outcome`  | When                                                                 |
| ---------- | -------------------------------------------------------------------- |
| `applied`  | It changed the subscription                                          |
| `replayed` | Its `event_id` was received before; nothing changed                  |
| `outdated` | An event that occurred after it was applied already; nothing changed |

- Of two events of the same instant the last received applies, except that `ended` stands.
- An `external_reference` names one subscriber for good: an event naming another is `400 VALIDATION_FAILED`.
- An `occurred_at` more than five minutes ahead of the server's clock is `400 VALIDATION_FAILED`.

### Status and plan state

| `status`   | `plan_state`                                                                            |
| ---------- | --------------------------------------------------------------------------------------- |
| `active`   | `active`                                                                                |
| `past_due` | `active` until `past_due_since` plus the plan's `grace_period_seconds`, then `past_due` |
| `paused`   | `ended`                                                                                 |
| `ended`    | `ended`                                                                                 |

The grace period ends by itself, with no event. An event that keeps the subscription `past_due` starts no new one.

### Whose calls it governs

A call in an actor group is under the group's subscription, whichever member makes it; any other call for an actor is under the actor's own. A subscriber with none is under no plan.

A subscriber's `ended` subscription governs only while it has no other. Of several not ended, the last created governs.

### The plan's quotas

They hold the subscriber's [turns](./quotas.md) and the [units](./quotas.md#unit-enforcement) your app reports for it, beside any quota of the project. An actor's plan counts only what it uses outside groups. A refusal is `429 QUOTA_EXCEEDED`, with `subscription_id` and `plan_id` in its `meta`.

The first breach of each window emits `subscriptions.quota_exceeded`, which a [webhook](./webhooks.md) delivers, in `monitor` mode too.

### The plan's cap

The `policy_ids` of the plan's state cap every check made for the subscriber: a request under its [actor token](./actor-tokens.md), the tool calls of its turns and what an [`On-Behalf-Of`](./tools.md#writing-on-behalf-of-a-tool-call) callback does. `${iam:ActorId}` is bound to the actor. Empty, they narrow nothing. A refusal names the subscription: `meta.denied_by` is `{ "type": "subscription", "id": "sub_…" }`.

Your app's own key, serving no actor, is not capped.

## Access Rules

- Each route needs its `subscriptions:*` action on `srn:project/<project>/subscription/<id>`.
- A request serving an actor reads its own subscriptions and those of the groups it is in; any other is `404`. It applies no event.
- Deleting an actor or an actor group deletes its subscriptions here, and cancels nothing at the gateway.
- A plan with subscriptions cannot be deleted: `409 PLAN_IN_USE`.

## Examples

### Apply an event

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine apply-subscription-event \
  --project-id proj_V1StGXR8Z5jdHi6B \
  --external-reference gateway-subscription-42 \
  --event-id gateway-event-7 \
  --occurred-at 2026-01-01T00:00:00Z \
  --actor-group-id agrp_V1StGXR8Z5jdHi6B \
  --plan-id plan_V1StGXR8Z5jdHi6B \
  --status active
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data } = await naturaliEngine.subscriptions.applySubscriptionEvent({
  body: {
    project_id: 'proj_V1StGXR8Z5jdHi6B',
    external_reference: 'gateway-subscription-42',
    event_id: 'gateway-event-7',
    occurred_at: '2026-01-01T00:00:00Z',
    actor_group_id: 'agrp_V1StGXR8Z5jdHi6B',
    plan_id: 'plan_V1StGXR8Z5jdHi6B',
    status: 'active',
  },
});
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST "$NATURALI_ENGINE_BASE_URL/api/v1/subscriptions/events" \
  -H "Authorization: Bearer $NATURALI_ENGINE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"project_id":"proj_V1StGXR8Z5jdHi6B","external_reference":"gateway-subscription-42","event_id":"gateway-event-7","occurred_at":"2026-01-01T00:00:00Z","actor_group_id":"agrp_V1StGXR8Z5jdHi6B","plan_id":"plan_V1StGXR8Z5jdHi6B","status":"active"}'
```

</TabItem>
</Tabs>
