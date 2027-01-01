---
description: 'Who subscribes to the plans a project sells to its users, in the state the payment gateway reports, and the features each one has now.'
---

import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';

# Subscriptions

The plans a project sells to its users are held by subscriptions: a Subscription puts an [actor](./actors.md) or an [actor group](./actor-groups.md) under a [plan](./plans.md), in the state its payment gateway last reported.

## Overview

A subscription belongs to a project and is identified by a public `id` prefixed with `sub_`. It is written only by events, so any gateway drives it: yours sends what happened, and the plan's quotas, policies and features for the new state apply to the subscriber's next check. It holds no price, card or payment provider.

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
| `ends_at`              | string \| null | When the gateway [will end it](#a-scheduled-end); `null` when no end is scheduled |
| `last_event_at`        | string         | When the last event applied occurred                                              |
| `created_at`           | string         | ISO 8601 creation timestamp                                                       |
| `updated_at`           | string         | ISO 8601 last-updated timestamp                                                   |

## Key Concepts

### Events

[`POST /api/v1/subscriptions/events`](/docs/api/subscriptions/apply-subscription-event) is the only write. An event states the subscription whole: its subscriber, plan, status, period and [scheduled end](#a-scheduled-end). What it leaves out is cleared. The first event of an `external_reference` creates the subscription.

Gateways send events twice and out of order, so each carries its own `id` and the time it occurred, `occurred_at`. The answer's `outcome` says what it did:

| `outcome`  | When                                                                 |
| ---------- | -------------------------------------------------------------------- |
| `applied`  | It changed the subscription                                          |
| `replayed` | Its `id` was received before; nothing changed                        |
| `outdated` | An event that occurred after it was applied already; nothing changed |

- Of two events of the same instant the last received applies, except that `ended` stands.
- An applied event emits `subscriptions.created` or `subscriptions.updated`; the other two emit nothing.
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

### A scheduled end

`ends_at` is when the gateway will end the subscription, as at the close of a period already paid once its subscriber cancels, or on any other date. It changes nothing by itself: the `status`, quotas, policies and features stay until an event states `ended`, even past that moment.

| The gateway           | Its event states                                 | `ends_at` after it |
| --------------------- | ------------------------------------------------ | ------------------ |
| Schedules an end      | `ends_at`                                        | That moment        |
| Moves it              | The other `ends_at`                              | The other moment   |
| Takes it back         | No `ends_at`, or `null`                          | `null`             |
| Changes the plan      | The new `plan_id`, and `ends_at` while it stands | What it states     |
| Ends the subscription | `ended`, with or without `ends_at`               | `null`             |

Send `ends_at` in every event while the end stands: one that leaves it out clears it. Each applied change emits `subscriptions.updated`, whose `data` carries it.

### Whose calls it governs

A call in an actor group is under the group's subscription, whichever member makes it; any other call for an actor is under the actor's own. A subscriber with none is under no plan.

A subscriber's `ended` subscription governs only while it has no other. Of several not ended, the last created governs.

### The plan's quotas

They hold the subscriber's [turns](./quotas.md) and the [units](./quotas.md#unit-enforcement) your app reports for it, beside any quota of the project. An actor's plan counts only what it uses outside groups. A refusal is `429 QUOTA_EXCEEDED`, with `subscription_id` and `plan_id` in its `meta`.

The first breach of each window, or of each `key` in it for a [`per_key`](./quotas.md#units-of-each-key) quota, emits `subscriptions.quota_exceeded`, which a [webhook](./webhooks.md) delivers, in `monitor` mode too.

### The plan's cap

The `policy_ids` of the plan's state cap every check made for the subscriber: a request under its [actor token](./actor-tokens.md), the tool calls of its turns and what an [`On-Behalf-Of`](./tools.md#writing-on-behalf-of-a-tool-call) callback does. `${iam:ActorId}` is bound to the actor. Empty, they narrow nothing. A refusal names the subscription: `meta.denied_by` is `{ "type": "subscription", "id": "sub_…" }`.

Your app's own key, serving no actor, is not capped.

### Entitlements

[`GET /api/v1/subscriptions/entitlements`](/docs/api/subscriptions/get-subscription-entitlements) answers what a subscriber has now, for your app to unlock:

| Field             | Description                                                                                |
| ----------------- | ------------------------------------------------------------------------------------------ |
| `features`        | The [features](./plans.md#features-are-what-your-app-unlocks) the plan lists for its state |
| `plan_id`         | The plan it is under                                                                       |
| `plan_state`      | The [state of the plan](#status-and-plan-state) that applies                               |
| `subscription_id` | The subscription that [governs](#whose-calls-it-governs)                                   |
| `valid_until`     | When the answer next changes with no event: the end of the grace period it is in           |

`actor_id` names an actor outside any group, `actor_group_id` a group, and both a member acting in the group. A subscriber with no subscription has no feature: `features` is `[]` and every other field `null`.

Keep the answer until `valid_until`, or until a [webhook](./webhooks.md) delivers `subscriptions.created` or `subscriptions.updated` for the subscriber, or `plans.updated` for its plan. `valid_until` is `null` when only an event changes the answer: reaching `current_period_end` or `ends_at` never does.

### Deleting the subscriber

Deleting an actor or an actor group deletes its subscriptions here, and cancels nothing at the gateway, which would keep charging the person. So the delete is `409 SUBSCRIPTION_ACTIVE`, with `meta.subscription_ids`, while a subscription of the subscriber has not `ended` and has no `ends_at`; nothing is deleted. End it at the gateway first: once an event states `ended`, or an `ends_at`, the delete goes through.

`active_subscriptions=delete` on [`DELETE /actors/{actor_id}`](/docs/api/actors/delete-actor) or [`DELETE /actor-groups/{actor_group_id}`](/docs/api/actor-groups/delete-actor-group) deletes them anyway; `refuse` is the default. A [formation](./formations.md) removing the subscriber is always refused.

An actor a [channel](./channels.md) created for a contact stays when the contact's data is erased, while such a subscription is its own.

## Access Rules

- Each route needs its `subscriptions:*` action on `srn:project/<project>/subscription/<id>`.
- A request serving an actor reads its own subscriptions and those of the groups it is in; any other is `404`. It applies no event.
- Of entitlements it reads its own, and with `actor_group_id` those of a group it is in; a request [acting in a group](./actor-groups.md) reads that group's. The [plan's cap](#the-plans-cap) holds this read too, so a state's policies allow `subscriptions:GetSubscriptionEntitlements` for its actors to read it.
- A plan with subscriptions cannot be deleted: `409 PLAN_IN_USE`.

## Examples

### Apply an event

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine apply-subscription-event \
  --project-id proj_V1StGXR8Z5jdHi6B \
  --external-reference gateway-subscription-42 \
  --id gateway-event-7 \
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
    id: 'gateway-event-7',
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
  -d '{"project_id":"proj_V1StGXR8Z5jdHi6B","external_reference":"gateway-subscription-42","id":"gateway-event-7","occurred_at":"2026-01-01T00:00:00Z","actor_group_id":"agrp_V1StGXR8Z5jdHi6B","plan_id":"plan_V1StGXR8Z5jdHi6B","status":"active"}'
```

</TabItem>
</Tabs>

### Read what a subscriber has

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine get-subscription-entitlements \
  --project-id proj_V1StGXR8Z5jdHi6B \
  --actor-group-id agrp_V1StGXR8Z5jdHi6B
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data } = await naturaliEngine.subscriptions.getSubscriptionEntitlements(
  {
    query: {
      project_id: 'proj_V1StGXR8Z5jdHi6B',
      actor_group_id: 'agrp_V1StGXR8Z5jdHi6B',
    },
  }
);

const canExport = data?.features.includes('case_export') ?? false;
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl "$NATURALI_ENGINE_BASE_URL/api/v1/subscriptions/entitlements?project_id=proj_V1StGXR8Z5jdHi6B&actor_group_id=agrp_V1StGXR8Z5jdHi6B" \
  -H "Authorization: Bearer $NATURALI_ENGINE_TOKEN"
```

</TabItem>
</Tabs>
