---
description: 'Declare what a subscriber may use and do while its subscription is active, past due or ended, with no payment provider in it.'
---

import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';

# Plans

A Plan names the limits and permissions a subscriber is under in each state of its subscription.

## Overview

A plan belongs to a project and is identified by a public `id` prefixed with `plan_`. Its subscriber is an [actor](./actors.md) or an [actor group](./actor-groups.md). It holds no price and no payment provider, so whichever gateway charges for it, the same plan decides what the subscriber gets. A plan alone limits nobody: it applies through a [subscription](./subscriptions.md).

> See the [Permissions Reference](../permissions.md) for the IAM action strings for this module.

## Data Model

| Field                  | Type    | Description                                                                               |
| ---------------------- | ------- | ----------------------------------------------------------------------------------------- |
| `id`                   | string  | Public identifier prefixed with `plan_`                                                   |
| `srn`                  | string  | `srn:project/<project>/plan/<id>`                                                         |
| `project_id`           | string  | The project that offers it                                                                |
| `name`                 | string  | Display name                                                                              |
| `grace_period_seconds` | integer | How long a `past_due` subscription stays under `active`; `0`, the default, gives no grace |
| `states`               | object  | [What each state names](#states)                                                          |
| `created_at`           | string  | ISO 8601 creation timestamp                                                               |
| `updated_at`           | string  | ISO 8601 last-updated timestamp                                                           |

## Key Concepts

### States

`states` holds all three, each with its `quotas` and its `policy_ids`:

| State      | When                                                          |
| ---------- | ------------------------------------------------------------- |
| `active`   | The subscription is paid, or past due within the grace period |
| `past_due` | A payment is missing and `grace_period_seconds` have gone by  |
| `ended`    | The subscription is over, or paused                           |

Both lists are required in every state, so a state that limits or forbids nothing says so with an empty one. `ended` with two empty lists leaves a former subscriber under no limit of the plan.

### Limits are quotas

A plan's quota counts the subscriber's own use:

| Field         | Description                                                                                                        |
| ------------- | ------------------------------------------------------------------------------------------------------------------ |
| `metric`      | `tokens`, `cost_usd` or `units`                                                                                    |
| `unit`        | The event a [`units`](./quotas.md#unit-enforcement) quota counts, such as `case`; required for it, and only for it |
| `window`      | `rolling_1m`, `rolling_1h`, `rolling_24h` or `calendar_month`                                                      |
| `limit`       | Greater than 0; an integer except for `cost_usd`                                                                   |
| `mode`        | `enforce` (the default) refuses what goes past the limit; `monitor` only counts it                                 |
| `on_unpriced` | For `cost_usd`: `block` (the default) or `allow`                                                                   |
| `meter_type`  | For `cost_usd`: the one meter counted; without it, every priced meter                                              |

They mean what they do on a [quota](./quotas.md). One state holds one quota per `metric`, `unit`, `window` and `meter_type`.

### Permissions are policies

What a plan allows or forbids is a [policy](./policies.md), never a quota: a `limit` of `0` is refused. A state's `policy_ids` are a cap, so an empty list forbids nothing.

The caller must hold every grant the policies carry, else `403 POLICY_GRANT_NOT_HELD`. A policy a plan names cannot be deleted.

### Changing a plan

[`PATCH /api/v1/plans/{plan_id}`](/docs/api/plans/update-plan) replaces each state it sends whole and leaves the others. A change applies to every subscriber's next check.

### Deleting a plan

A plan with subscriptions, ended ones included, cannot be deleted: `409 PLAN_IN_USE`.

## Access Rules

- Each route needs its `plans:*` action on `srn:project/<project>/plan/<id>`.
- A [formation](./formations.md) declares a plan as `plan`, with `name`, `grace_period_seconds` and `states`.

## Examples

### Create a plan

Thirty cases a month; reading only once a payment is missing for seven days, or the subscription ends.

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine create-plan \
  --project-id proj_V1StGXR8Z5jdHi6B \
  --name Clinic \
  --grace-period-seconds 604800 \
  --states '{"active":{"quotas":[{"metric":"units","unit":"case","window":"calendar_month","limit":30}],"policy_ids":[]},"past_due":{"quotas":[],"policy_ids":["pol_V1StGXR8Z5jdHi6B"]},"ended":{"quotas":[],"policy_ids":["pol_V1StGXR8Z5jdHi6B"]}}'
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const readOnly = { quotas: [], policy_ids: ['pol_V1StGXR8Z5jdHi6B'] };

const { data: plan } = await naturaliEngine.plans.createPlan({
  body: {
    project_id: 'proj_V1StGXR8Z5jdHi6B',
    name: 'Clinic',
    grace_period_seconds: 604800,
    states: {
      active: {
        quotas: [
          {
            metric: 'units',
            unit: 'case',
            window: 'calendar_month',
            limit: 30,
          },
        ],
        policy_ids: [],
      },
      past_due: readOnly,
      ended: readOnly,
    },
  },
});
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST "$NATURALI_ENGINE_BASE_URL/api/v1/plans" \
  -H "Authorization: Bearer $NATURALI_ENGINE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"project_id":"proj_V1StGXR8Z5jdHi6B","name":"Clinic","grace_period_seconds":604800,"states":{"active":{"quotas":[{"metric":"units","unit":"case","window":"calendar_month","limit":30}],"policy_ids":[]},"past_due":{"quotas":[],"policy_ids":["pol_V1StGXR8Z5jdHi6B"]},"ended":{"quotas":[],"policy_ids":["pol_V1StGXR8Z5jdHi6B"]}}}'
```

</TabItem>
</Tabs>
