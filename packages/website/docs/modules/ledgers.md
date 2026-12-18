---
description: 'Keep balances in accounts moved only by double-entry transfers, with floors checked under a row lock and idempotent writes.'
---

import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';

# Ledgers

A Ledger holds accounts in one unit, such as `BRL` or `credits`, and the transfers that move amounts between them. Every transfer debits one account and credits another by the same amount, so the ledger always sums to zero.

## Overview

Use a ledger for prepaid credit, wallets, allowances or any balance that must never be spent twice. An account is named by a key you choose, such as `actor:actor_V1StGXR8Z5jdHi6B`, and a transfer is the only way its balance changes: there is no "set balance" write. Each transfer writes one entry on each side, so an account's history is its list of entries and its balance is their sum.

> See the [Permissions Reference](../permissions.md) for the IAM action strings for this module.

## Data Model

### Ledger

| Field         | Type           | Description                                         |
| ------------- | -------------- | --------------------------------------------------- |
| `id`          | string         | Public identifier prefixed with `ldg_`              |
| `srn`         | string         | `srn:project/<project>/ledger/<id>`                 |
| `project_id`  | string         | The project the ledger belongs to                   |
| `name`        | string         | Unique within the project                           |
| `unit`        | string         | What an amount counts; immutable                    |
| `scale`       | integer        | Decimal places of every amount, `0`–`18`; immutable |
| `description` | string \| null | Free text                                           |
| `metadata`    | object \| null | A JSON object of your own, stored as written        |
| `created_at`  | string         | ISO 8601 creation timestamp                         |
| `updated_at`  | string         | ISO 8601 last-updated timestamp                     |

### Account

| Field                | Type           | Description                                                                                  |
| -------------------- | -------------- | -------------------------------------------------------------------------------------------- |
| `srn`                | string         | `srn:project/<project>/ledger/<ledger>/ledger_account/<key>`                                 |
| `ledger_id`          | string         | The ledger holding the account                                                               |
| `key`                | string         | 1–256 letters, digits and `. _ : @ -`, starting with a letter or digit; unique in the ledger |
| `balance`            | string         | Decimal string in the ledger's scale                                                         |
| `min_balance`        | string \| null | The floor a debit may not cross; `null` is unbounded. Defaults to `"0"`                      |
| `status`             | string         | `active` or `frozen`                                                                         |
| `metadata`           | object \| null | A JSON object of your own                                                                    |
| `balance_updated_at` | string \| null | When the last transfer moved a bounded account; `null` for an unbounded one                  |
| `created_at`         | string         | ISO 8601 creation timestamp                                                                  |
| `updated_at`         | string         | ISO 8601 last-updated timestamp                                                              |

### Transfer

| Field                  | Type           | Description                                                             |
| ---------------------- | -------------- | ----------------------------------------------------------------------- |
| `id`                   | string         | Public identifier prefixed with `ltr_`                                  |
| `srn`                  | string         | `srn:project/<project>/ledger/<ledger>/ledger_transfer/<id>`            |
| `ledger_id`            | string         | The ledger the transfer belongs to                                      |
| `from`                 | string         | Key of the debited account                                              |
| `to`                   | string         | Key of the credited account                                             |
| `amount`               | string         | Decimal string greater than zero, in the ledger's scale                 |
| `external_ref`         | string \| null | Your reference, unique in the ledger; see [Exactly once](#exactly-once) |
| `description`          | string \| null | Free text                                                               |
| `metadata`             | object \| null | A JSON object of your own, copied onto both entries                     |
| `reverses_transfer_id` | string \| null | The transfer this one reverses                                          |
| `created_at`           | string         | ISO 8601 creation timestamp                                             |

### Entry

| Field           | Type           | Description                                   |
| --------------- | -------------- | --------------------------------------------- |
| `transfer_id`   | string         | The transfer that wrote the entry             |
| `direction`     | string         | `debit` or `credit`                           |
| `amount`        | string         | Decimal string                                |
| `balance_after` | string         | The account's balance once this entry applied |
| `counterparty`  | string         | Key of the account on the other side          |
| `external_ref`  | string \| null | The transfer's `external_ref`                 |
| `metadata`      | object \| null | The transfer's `metadata`                     |
| `created_at`    | string         | ISO 8601 creation timestamp                   |

## Key Concepts

### Amounts

Every amount is a decimal string, such as `"12.50"`, never a JSON number, and is stored as an integer count of the ledger's smallest unit. An amount with more decimals than `scale`, or outside the signed 64-bit range once scaled, is `400 VALIDATION_FAILED`; a transfer amount must be greater than zero. Responses always write every decimal of the scale: `"12.5"` reads back as `"12.50"`.

### Accounts and floors

[`PUT /api/v1/ledgers/{ledger_id}/accounts/{key}`](/docs/api/ledgers/put-ledger-account) opens an account (`201`) or updates its `min_balance`, `status` and `metadata` (`200`). A new account's floor is `"0"`; a negative floor is an overdraft limit.

An account is **bounded** when it has a floor and **unbounded** when `min_balance` is `null`. Which one is fixed when the account opens: the floor may move between amounts but never to or from `null` (`400 VALIDATION_FAILED`). A bounded account keeps its balance as a counter, and a transfer debiting it locks its row, so two concurrent debits cannot both pass the floor. An unbounded account, such as the source that issues credit, takes no lock and keeps no counter: any number of transfers touch it at once, and its balance is summed from its entries when read.

A `frozen` account refuses every debit with `409 LEDGER_ACCOUNT_FROZEN` and still takes credits.

### Transfers

[`POST /api/v1/ledgers/{ledger_id}/transfers`](/docs/api/ledgers/create-ledger-transfer) moves `amount` from `from` to `to` in one database transaction:

| Refusal                                                 | Status | `code`                                                                            |
| ------------------------------------------------------- | ------ | --------------------------------------------------------------------------------- |
| An account key names no account                         | `404`  | `RESOURCE_NOT_FOUND`                                                              |
| The debit would take a bounded source below its floor   | `409`  | `LEDGER_INSUFFICIENT_BALANCE`, `meta` `{ account, balance, min_balance, amount }` |
| The source is frozen                                    | `409`  | `LEDGER_ACCOUNT_FROZEN`                                                           |
| `from` equals `to`, or an amount is not a valid decimal | `400`  | `VALIDATION_FAILED`                                                               |

[`POST /api/v1/ledgers/{ledger_id}/transfer-batches`](/docs/api/ledgers/create-ledger-transfer-batch) writes up to 100 transfers atomically: all of them, or none when any is refused. Accounts are locked in one order, so overlapping batches never deadlock.

### Exactly once

A transfer carrying `external_ref` is written once per ledger. Sending the same `external_ref` with the same values answers `200` with the original transfer; different values answer `409 LEDGER_EXTERNAL_REF_CONFLICT`. Use your own id for the event being paid for, such as an order or a run.

An `Idempotency-Key` header (or `idempotency_key` in the body) replays the stored answer the same way; the key with another body is `409 IDEMPOTENCY_KEY_REUSED`. See [Idempotency](../advanced/idempotency.md).

### Reversals

[`POST /api/v1/ledgers/{ledger_id}/transfers/{transfer_id}/reverse`](/docs/api/ledgers/reverse-ledger-transfer) writes a new transfer moving the same amount back, with `reverses_transfer_id` naming the original. It is checked like any transfer: reversing a credit already spent is refused by the floor. A transfer is reversed at most once (`409 LEDGER_TRANSFER_ALREADY_REVERSED`, `meta.reversal_id`), and history is never rewritten.

### Entries and statements

[`GET /api/v1/ledgers/{ledger_id}/accounts/{key}/entries`](/docs/api/ledgers/list-ledger-account-entries) lists an account's entries newest first; `?metadata=<JSON>` narrows them by the transfer's metadata with the grammar [documents](./documents.md) use for `metadata`, such as `{"run_id":"run_42"}`.

[`GET /api/v1/ledgers/{ledger_id}/accounts/{key}/statement`](/docs/api/ledgers/get-ledger-account-statement) sums a period `[from, to)`: `opening_balance`, `credits`, `debits` and `closing_balance`. With `group_by=metadata.<key>`, it also returns `groups`, the credits and debits for each value of that key, which sum to the totals.

### Deleting

[`DELETE /api/v1/ledgers/{ledger_id}`](/docs/api/ledgers/delete-ledger) removes a ledger with no transfers; one with any is `409 LEDGER_HAS_TRANSFERS`. Deleting the project removes its ledgers only with `force=true`.

### Formations

`ledger` and `ledger_account` are [formation](./formations.md) resource types; transfers are never declared. A declared account's physical id is `<ledger_id>/<key>`; changing `unit`, `scale`, `ledger_id` or `key` in a template fails the update, and removing an account any transfer names is refused.

## Access Rules

- A ledger is `srn:project/<project>/ledger/<id>`; an account is named under it, `…/ledger/<id>/ledger_account/<key>`, and a transfer `…/ledger/<id>/ledger_transfer/<id>`. A grant on the ledger reaches its accounts and transfers.
- Account routes, and the transfer routes, check their action on the account they name, with its key as `ledgers:AccountKey`. A transfer is checked on its source account: whoever may debit `from` may pay anyone in the ledger. A batch is checked on each source it debits.
- A reversal is checked on the transfer it reverses.
- A read the caller may not make answers `404`; a write answers `403`.

To let an actor token read and spend only its own account, bind the key to the actor:

```json
{
  "statement": [
    {
      "effect": "Allow",
      "action": [
        "ledgers:GetLedgerAccount",
        "ledgers:ListLedgerAccountEntries",
        "ledgers:CreateLedgerTransfer"
      ],
      "resource": [
        "srn:project/proj_V1StGXR8Z5jdHi6B/ledger/ldg_V1StGXR8Z5jdHi6B/ledger_account"
      ],
      "condition": {
        "StringEquals": { "ledgers:AccountKey": "actor:${iam:ActorId}" }
      }
    }
  ]
}
```

A `builtin` tool over `get-ledger-account`, `list-ledger-account-entries` or `create-ledger-transfer` pins the account the same way with `preset_parameters_by_action`, such as `{ "key": "actor:{{context:actor_id}}" }`.

## Examples

### Create a ledger and an account

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine create-ledger --project-id proj_V1StGXR8Z5jdHi6B --name credits --unit BRL --scale 2
naturali-engine put-ledger-account --ledger-id ldg_V1StGXR8Z5jdHi6B --key issuer --min-balance null
naturali-engine put-ledger-account --ledger-id ldg_V1StGXR8Z5jdHi6B --key actor:actor_V1StGXR8Z5jdHi6B
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data: ledger } = await naturaliEngine.ledgers.createLedger({
  body: {
    project_id: 'proj_V1StGXR8Z5jdHi6B',
    name: 'credits',
    unit: 'BRL',
    scale: 2,
  },
});
await naturaliEngine.ledgers.putLedgerAccount({
  path: { ledger_id: ledger.id, key: 'issuer' },
  body: { min_balance: null },
});
await naturaliEngine.ledgers.putLedgerAccount({
  path: { ledger_id: ledger.id, key: 'actor:actor_V1StGXR8Z5jdHi6B' },
  body: {},
});
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST "$NATURALI_ENGINE_BASE_URL/api/v1/ledgers" \
  -H "Authorization: Bearer $NATURALI_ENGINE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"project_id":"proj_V1StGXR8Z5jdHi6B","name":"credits","unit":"BRL","scale":2}'
curl -X PUT "$NATURALI_ENGINE_BASE_URL/api/v1/ledgers/ldg_V1StGXR8Z5jdHi6B/accounts/issuer" \
  -H "Authorization: Bearer $NATURALI_ENGINE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"min_balance":null}'
curl -X PUT "$NATURALI_ENGINE_BASE_URL/api/v1/ledgers/ldg_V1StGXR8Z5jdHi6B/accounts/actor:actor_V1StGXR8Z5jdHi6B" \
  -H "Authorization: Bearer $NATURALI_ENGINE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
```

</TabItem>
</Tabs>

### Move an amount once

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine create-ledger-transfer \
  --ledger-id ldg_V1StGXR8Z5jdHi6B \
  --from issuer \
  --to actor:actor_V1StGXR8Z5jdHi6B \
  --amount 50.00 \
  --external-ref order-1042
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data } = await naturaliEngine.ledgers.createLedgerTransfer({
  path: { ledger_id: 'ldg_V1StGXR8Z5jdHi6B' },
  body: {
    from: 'issuer',
    to: 'actor:actor_V1StGXR8Z5jdHi6B',
    amount: '50.00',
    external_ref: 'order-1042',
  },
});
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST "$NATURALI_ENGINE_BASE_URL/api/v1/ledgers/ldg_V1StGXR8Z5jdHi6B/transfers" \
  -H "Authorization: Bearer $NATURALI_ENGINE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"from":"issuer","to":"actor:actor_V1StGXR8Z5jdHi6B","amount":"50.00","external_ref":"order-1042"}'
```

</TabItem>
</Tabs>
