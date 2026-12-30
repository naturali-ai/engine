---
description: "Charge an organization's priced usage to a ledger account and refuse new spend once the account reaches its floor or the month's charges reach a limit."
---

import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';

# Spend Bindings

A Spend Binding names the [ledger](./ledgers.md) account that pays for an [organization](./organizations.md)'s priced usage, charges each priced [usage](./usage.md) event to it, and refuses new spend once the account cannot pay or the month's charges reach the binding's limit.

## Overview

The deployment's operator writes one binding per organization. Every priced model call of a project in that organization, embeddings included, debits the payer account by its `cost_usd`, in the same transaction that records the usage event. Before a model call or an embedding write the binding charges starts, the payer's balance is read against its floor, and the call is refused when it cannot pay. A running generation is never stopped: its charges may take the account below its floor. To charge each of a project's actors from its own account, in any unit, see [Actor Spend Bindings](./actor-spend-bindings.md).

> See the [Permissions Reference](../permissions.md) for the IAM action strings for this module.

## Data Model

### Spend Binding

| Field                | Type           | Description                                                                                                                              |
| -------------------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                 | string         | Public identifier prefixed with `spb_`                                                                                                   |
| `srn`                | string         | `srn:project/<project>/spend_binding/<id>`                                                                                               |
| `project_id`         | string         | The project of the payer's ledger                                                                                                        |
| `payer`              | object         | `{ ledger_id, key }`: the account each charge debits. Its ledger's `unit` is `USD`                                                       |
| `pays_for`           | object         | `{ type: "organization", id }`: whose usage is charged. One binding per organization                                                     |
| `to`                 | string         | The account each charge credits, in the payer's ledger                                                                                   |
| `charges`            | object         | `{ provider_system_tags, embeddings }`; see [What is charged](#what-is-charged)                                                          |
| `refuse_at`          | string         | `at_floor` (default) or `below_floor`; see [Refusing spend](#refusing-spend)                                                             |
| `low_balance`        | string \| null | Decimal string; crossing it downward fires `spend_bindings.balance_low`. `null` fires none                                               |
| `monthly_limit`      | string \| null | Decimal string: what the binding may charge in a UTC calendar month. `null` (default) sets no limit; see [Monthly limit](#monthly-limit) |
| `monthly_limit_mode` | string         | `enforce` (default) or `monitor`                                                                                                         |
| `monthly_charged`    | string         | Read-only: what the binding charged in the current UTC calendar month                                                                    |
| `description`        | string \| null | Free text                                                                                                                                |
| `created_at`         | string         | ISO 8601 creation timestamp                                                                                                              |
| `updated_at`         | string         | ISO 8601 last-updated timestamp                                                                                                          |

`payer` and `pays_for` are fixed at create; delete the binding and create another to change them.

## Key Concepts

### What is charged

- Only `llm_tokens` usage events with a `cost_usd` above zero are charged; an unpriced call charges nothing.
- `charges.embeddings` (default `true`) decides whether embedding events are charged, whatever their provider.
- `charges.provider_system_tags` maps a [system tag](./iam.md#system-tags) key to the values billed to the binding, such as `{ "billing_payer": ["platform"] }`. A provider is charged only when its `system_tags` carry a listed value under one of the keys; one carrying none of them, or another value, is not. `{}` charges every provider.
- The operator classifies a provider at create, with `system_tags` on [`POST /api/v1/ai-providers`](/docs/api/ai-providers/create-ai-provider), or later through [`PUT /api/v1/ai-providers/{ai_provider_id}/system-tags`](/docs/api/ai-providers/replace-ai-provider-system-tags). Usage with no provider is charged only under `{}`.

### Charges

Each charge is a [transfer](./ledgers.md#transfers) from `payer.key` to `to`, written in the usage event's transaction:

- `amount` is `cost_usd` rounded up to the ledger's `scale`.
- `external_ref` is the usage event's id (`ue_…`), so a usage event is charged once.
- `metadata` is `{ project_id, provider_id, source, usage_event_id }`.
- The transfer may take the payer below its `min_balance`: the usage already happened. Its `allow_below_min_balance` reads `false`, since no request asked for it.
- A charge that fails (a frozen or deleted account) leaves the usage event recorded and is logged.

### Operator charges

An operator whose own services spend on an organization's behalf charges that spend to the same binding, so one balance and one monthly limit cover both:

1. Before the work, [`POST /api/v1/spend-bindings/{spend_binding_id}/check`](/docs/api/spend-bindings/check-spend-binding) answers `204`, or the refusal a charged model call gets ([Refusing spend](#refusing-spend), [Monthly limit](#monthly-limit)).
2. After it, [`POST /api/v1/spend-bindings/{spend_binding_id}/charges`](/docs/api/spend-bindings/charge-spend-binding) debits `amount` from the payer.

- `external_ref` is required and unique in the ledger. The same reference with the same values answers `200` and charges nothing again, so a charge whose response was lost is sent again as it was. Other values are `409 LEDGER_EXTERNAL_REF_CONFLICT`.
- A charge adds to `monthly_charged`, fires the same events and may take the payer below its floor, as a usage charge does. `charges` filters usage events only.
- A charge to a frozen payer is refused with `409 LEDGER_ACCOUNT_FROZEN` and nothing is written.
- `amount` has at most the ledger's `scale` decimal places. Sum smaller spend and charge it together.

### Refusing spend

Before each model call and embedding write in a bound project that the binding charges (see [What is charged](#what-is-charged)), the payer account is read:

| `refuse_at`   | Refused when             |
| ------------- | ------------------------ |
| `at_floor`    | `balance <= min_balance` |
| `below_floor` | `balance < min_balance`  |

A frozen or missing payer account is refused too; an unbounded account (`min_balance: null`) never is. The refusal is `402 SPEND_UNPAYABLE`, with `meta.balance` and `meta.min_balance`. A deployment registers its own refusal under `organization_wallet_refusal` in the IAM registrations file, in the shape of [`organization_storage_refusal`](./quotas.md#organization-storage-quota); `meta` then carries `balance` and `min_balance` beside the registered values.

- A model call is asked once its model is resolved: a generation, a chat completion, a decision, a judge or a memory extraction is refused when the binding charges its provider. A model route is refused when the binding charges any of its targets, since a failover bills whichever target answers.
- An embedding write is refused when `charges.embeddings` is `true`. A knowledge search's query embedding is charged and never refused.
- A request is answered the refusal. Refused work the runtime runs on its own pauses, a [playbook case](./playbooks.md#pausing-a-case) included, and continues on resume once the account pays; an eval run fails. The [monthly limit](#monthly-limit) refuses the same way. What each kind of work does is in [steps of internal work](./iam.md#steps-of-internal-work).
- A tool execution runs no model of its own and is never refused; a model call it makes is asked as any other.

### Monthly limit

`monthly_limit` bounds what the binding charges in a UTC calendar month, whatever the payer's balance: the floor bounds what the account can pay, the limit what it means to spend.

- Each charge adds its `amount` to `monthly_charged`, in the charge's transaction. The count starts again at `0` when the UTC month turns.
- `enforce`: before a call the binding charges, the call is refused once `monthly_charged` is at or above `monthly_limit`. A call the binding does not charge runs. A running generation is never stopped, so the month's charges may pass the limit.
- `monitor`: nothing is refused.
- In both modes, the charge that takes `monthly_charged` to or above the limit fires `spend_bindings.monthly_limit_exceeded`, once a month.
- Lowering the limit below `monthly_charged` refuses the next charged call; raising it or setting `null` admits it again.

The refusal is `429 SPEND_LIMIT_REACHED`, with `meta.used` and `meta.limit`. A deployment registers its own refusal under `organization_spend_limit_refusal` in the IAM registrations file, in the same shape as `organization_wallet_refusal`; `meta` then carries `used` and `limit` beside the registered values. The limit is checked before the floor.

### Events

Each event is delivered in the binding's project, on its `spend_binding` record, with `charged_project_id` (the project whose usage or call caused it, `null` for an [operator charge or check](#operator-charges)) and, but for `monthly_limit_exceeded`, `balance` and `min_balance`:

| Event                                   | Fires when                                                                                                                     |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `spend_bindings.balance_low`            | A charge takes the balance from above `low_balance` to at or below it                                                          |
| `spend_bindings.balance_depleted`       | A charge takes the balance from above `min_balance` to at or below it                                                          |
| `spend_bindings.refused`                | A call is refused because the payer cannot pay                                                                                 |
| `spend_bindings.monthly_limit_exceeded` | A charge takes `monthly_charged` to or above `monthly_limit`, once a month; carries `used` and `limit` instead of the balances |

## Access Rules

- Only an unrestricted credential creates, reads, updates, deletes, charges and checks a binding; any other credential is `403 ADMIN_CREDENTIAL_REQUIRED`.
- The binding may live in any project: its ledger's project need not belong to the organization it pays for.
- A binding changes no permission: a refused call is refused whatever the caller may do.

## Errors

| Code                           | Status | When                                                                                                                                                  |
| ------------------------------ | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SPEND_UNPAYABLE`              | `402`  | The payer account is at or below its floor, frozen or missing                                                                                         |
| `SPEND_LIMIT_REACHED`          | `429`  | An `enforce` binding charged its `monthly_limit` this UTC month                                                                                       |
| `SPEND_BINDING_CONFLICT`       | `409`  | The organization already has a binding                                                                                                                |
| `LEDGER_ACCOUNT_FROZEN`        | `409`  | An operator charge debits a frozen payer                                                                                                              |
| `LEDGER_EXTERNAL_REF_CONFLICT` | `409`  | An operator charge's `external_ref` names a transfer of other values                                                                                  |
| `VALIDATION_FAILED`            | `400`  | The ledger's unit is not `USD`, `payer.key` or `to` names no account, they are the same account, `monthly_limit` is negative, or a field is malformed |

## Examples

### Bind an organization to a payer account

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine create-spend-binding \
  --payer '{"ledger_id":"ldg_V1StGXR8Z5jdHi6B","key":"org:org_V1StGXR8Z5jdHi6B"}' \
  --pays-for '{"type":"organization","id":"org_V1StGXR8Z5jdHi6B"}' \
  --to revenue \
  --charges '{"provider_system_tags":{"billing_payer":["platform"]},"embeddings":true}' \
  --low-balance 5.00
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data: binding } = await naturaliEngine.spendBindings.createSpendBinding(
  {
    body: {
      payer: {
        ledger_id: 'ldg_V1StGXR8Z5jdHi6B',
        key: 'org:org_V1StGXR8Z5jdHi6B',
      },
      pays_for: { type: 'organization', id: 'org_V1StGXR8Z5jdHi6B' },
      to: 'revenue',
      charges: {
        provider_system_tags: { billing_payer: ['platform'] },
        embeddings: true,
      },
      low_balance: '5.00',
    },
  }
);
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST "$NATURALI_ENGINE_BASE_URL/api/v1/spend-bindings" \
  -H "Authorization: Bearer $NATURALI_ENGINE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"payer":{"ledger_id":"ldg_V1StGXR8Z5jdHi6B","key":"org:org_V1StGXR8Z5jdHi6B"},"pays_for":{"type":"organization","id":"org_V1StGXR8Z5jdHi6B"},"to":"revenue","charges":{"provider_system_tags":{"billing_payer":["platform"]},"embeddings":true},"low_balance":"5.00"}'
```

</TabItem>
</Tabs>

### Find an organization's binding

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine list-spend-bindings --organization-id org_V1StGXR8Z5jdHi6B
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data } = await naturaliEngine.spendBindings.listSpendBindings({
  query: { organization_id: 'org_V1StGXR8Z5jdHi6B' },
});
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl "$NATURALI_ENGINE_BASE_URL/api/v1/spend-bindings?organization_id=org_V1StGXR8Z5jdHi6B" \
  -H "Authorization: Bearer $NATURALI_ENGINE_TOKEN"
```

</TabItem>
</Tabs>

### Charge spend metered elsewhere

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine charge-spend-binding \
  --spend-binding-id spb_V1StGXR8Z5jdHi6B \
  --amount 0.0125 \
  --external-ref functions-2030-01-15T10:05
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data: charge } = await naturaliEngine.spendBindings.chargeSpendBinding({
  path: { spend_binding_id: 'spb_V1StGXR8Z5jdHi6B' },
  body: { amount: '0.0125', external_ref: 'functions-2030-01-15T10:05' },
});
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST "$NATURALI_ENGINE_BASE_URL/api/v1/spend-bindings/spb_V1StGXR8Z5jdHi6B/charges" \
  -H "Authorization: Bearer $NATURALI_ENGINE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"amount":"0.0125","external_ref":"functions-2030-01-15T10:05"}'
```

</TabItem>
</Tabs>
