---
description: "Charge each actor's or actor group's priced usage to its own ledger account, in any unit, and refuse new work once that account reaches its floor."
---

import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';

# Actor Spend Bindings

An Actor Spend Binding names the [ledger](./ledgers.md) of a project that pays each [actor](./actors.md)'s priced usage from that actor's own account, `actor:<actor_id>`, and refuses an actor's new work once its account cannot pay. A call made in an [actor group](./actor-groups.md)'s context is paid from the group's account instead, `actor_group:<actor_group_id>`; see [Who pays](#who-pays).

## Overview

An app selling credits to its users keeps one account per actor in a ledger of its own unit, such as `credits`, and credits it as the user buys. A binding on the project then debits each priced [usage](./usage.md) event attributed to an actor from that actor's account, at the rate the binding declares, in the same transaction that records the usage event. Before new work for an actor starts, its account is read against its floor, and the work is refused when it cannot pay. A running generation is never stopped: its charges may take the account below its floor, and only its next tool call is refused.

The binding charges the app's own users; it changes nothing the project's owner pays. An organization's [spend binding](./spend-bindings.md), when there is one, still charges the same usage in `USD`.

> See the [Permissions Reference](../permissions.md) for the IAM action strings for this module.

## Data Model

### Actor Spend Binding

| Field           | Type           | Description                                                                                       |
| --------------- | -------------- | ------------------------------------------------------------------------------------------------- |
| `id`            | string         | Public identifier prefixed with `asb_`                                                            |
| `srn`           | string         | `srn:project/<project>/actor_spend_binding/<id>`                                                  |
| `project_id`    | string         | The project whose actors are charged, which holds the ledger                                      |
| `payer`         | object         | `{ ledger_id, key }`: the ledger actors and actor groups pay from; `key` is always `actor:{actor_id}` |
| `to`            | string         | The account each charge credits, in the payer's ledger; never an `actor:` or `actor_group:` account |
| `units_per_usd` | string         | Ledger units charged per US dollar, a decimal string above zero; see [Charges](#charges)          |
| `refuse_at`     | string         | `at_floor` (default) or `below_floor`; see [Refusing spend](#refusing-spend)                      |
| `description`   | string \| null | Free text                                                                                         |
| `created_at`    | string         | ISO 8601 creation timestamp                                                                       |
| `updated_at`    | string         | ISO 8601 last-updated timestamp                                                                   |

A project has at most one binding. `payer` is fixed at create; delete the binding and create another to change it.

## Key Concepts

### Who pays

| The call is made                                      | Account charged                  |
| ----------------------------------------------------- | -------------------------------- |
| In an [actor group](./actor-groups.md)'s context      | `actor_group:<actor_group_id>`   |
| By an actor, in no group's context                    | `actor:<actor_id>`               |
| With neither                                          | None                             |

Exactly one account pays for a call. A group pays for every member's calls in its context, and a member needs no account of its own for them; a group that cannot pay refuses them even when the member's own account could. Being in a group is not enough: an actor's calls outside its context stay on `actor:<actor_id>`, and an actor in two groups spends from the one each call is made in. What puts a call in a group's context is in [Actor Groups](./actor-groups.md).

### What is charged

Every usage event of the project with a `cost_usd` above zero and a [payer](#who-pays) is charged to it: the tokens and embeddings of a turn the actor started or a [session](./agents.md) of the actor, and any other priced meter row attributed to it. Usage with no payer, or unpriced, charges nothing.

### Charges

Each charge is a [transfer](./ledgers.md#transfers) from the [payer's](#who-pays) account to `to`, written in the usage event's transaction:

- `amount` is `cost_usd × units_per_usd`, rounded up to the ledger's `scale`. With `units_per_usd: "1000"` on a `credits` ledger of scale `2`, a call costing `$0.0012` charges `1.20` credits.
- `external_ref` is the usage event's id (`ue_…`), so a usage event is charged once.
- `metadata` is `{ project_id, actor_id, actor_group_id, cost_usd, units_per_usd, provider_id, source, usage_event_id }`; `actor_id` is the member who spent, and `actor_group_id` is `null` outside a group.
- The transfer may take the account below its `min_balance`: the usage already happened.
- A charge that fails (a frozen or missing account) leaves the usage event recorded and is logged.

Credit an account with a [transfer](./ledgers.md#transfers) to it; create it first with [`PUT /api/v1/ledgers/{ledger_id}/accounts/{key}`](/docs/api/ledgers/put-ledger-account), keyed `actor:<actor_id>` or `actor_group:<actor_group_id>`.

### Refusing spend

Before new work a [payer](#who-pays) is charged for starts in a bound project, the payer's account is read: a turn (a generation or a session message naming the actor, or a session whose actor it is), an ingest naming the actor ([`POST /api/v1/documents/ingest`](/docs/api/documents/ingest-document) with `actor_id` or `session_id`), and each tool call attributed to the actor, including one a running turn makes and a [direct call](./tools.md#calling-a-tool-directly) with `actor_id`:

| `refuse_at`   | Refused when             |
| ------------- | ------------------------ |
| `at_floor`    | `balance <= min_balance` |
| `below_floor` | `balance < min_balance`  |

A payer with no account in the ledger, or a frozen one, is refused too; an unbounded account (`min_balance: null`) never is. The refusal is `402 ACTOR_SPEND_UNPAYABLE`, with `meta.actor_id`, `meta.actor_group_id` (`null` outside a group), `meta.account_key` (the account that could not pay), `meta.balance` and `meta.min_balance` (`null` for a missing account). Work with no payer is never refused by the binding.

A request is answered the refusal. Work the runtime runs for the actor pauses: a [playbook case](./playbooks.md#pausing-a-case) whose node is refused pauses, the node's execution `queued` with the refusal as its `error`, and runs it on resume once the account is credited. What each kind of work does is in [steps of internal work](./iam.md#steps-of-internal-work).

## Access Rules

- A project member creates, reads, updates and deletes the project's binding with the `actor-spend-bindings:*` actions on `srn:project/<project>/actor_spend_binding/<id>`.
- The ledger must belong to the binding's project.
- A binding changes no permission: a refused turn is refused whatever the caller may do.
- A [formation](./formations.md) declares one as `actor_spend_binding`.

## Errors

| Code                           | Status | When                                                                                                                       |
| ------------------------------ | ------ | -------------------------------------------------------------------------------------------------------------------------- |
| `ACTOR_SPEND_UNPAYABLE`        | `402`  | The payer's account is missing, frozen, or at or below its floor                                                         |
| `ACTOR_SPEND_BINDING_CONFLICT` | `409`  | The project already has a binding                                                                                          |
| `VALIDATION_FAILED`            | `400`  | `payer.ledger_id` names no ledger of the project, `to` names no account or an `actor:` or `actor_group:` one, or `units_per_usd` is not above zero |

## Examples

### Charge each actor 1000 credits per dollar

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine create-actor-spend-binding \
  --project-id proj_V1StGXR8Z5jdHi6B \
  --payer '{"ledger_id":"ldg_V1StGXR8Z5jdHi6B"}' \
  --to revenue \
  --units-per-usd 1000
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data: binding } =
  await naturaliEngine.actorSpendBindings.createActorSpendBinding({
    body: {
      project_id: 'proj_V1StGXR8Z5jdHi6B',
      payer: { ledger_id: 'ldg_V1StGXR8Z5jdHi6B' },
      to: 'revenue',
      units_per_usd: '1000',
    },
  });
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST "$NATURALI_ENGINE_BASE_URL/api/v1/actor-spend-bindings" \
  -H "Authorization: Bearer $NATURALI_ENGINE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"project_id":"proj_V1StGXR8Z5jdHi6B","payer":{"ledger_id":"ldg_V1StGXR8Z5jdHi6B"},"to":"revenue","units_per_usd":"1000"}'
```

</TabItem>
</Tabs>

### Find a project's binding

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine list-actor-spend-bindings --project-id proj_V1StGXR8Z5jdHi6B
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data } =
  await naturaliEngine.actorSpendBindings.listActorSpendBindings({
    query: { project_id: 'proj_V1StGXR8Z5jdHi6B' },
  });
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl "$NATURALI_ENGINE_BASE_URL/api/v1/actor-spend-bindings?project_id=proj_V1StGXR8Z5jdHi6B" \
  -H "Authorization: Bearer $NATURALI_ENGINE_TOKEN"
```

</TabItem>
</Tabs>
