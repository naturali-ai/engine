---
description: "Store application data as keyed JSON items, filtered by data and tags and written under optimistic concurrency."
---

import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';

# Collections

A Collection holds JSON items addressed by a key you choose: application data an agent or an integration reads and writes, with no embedding and no backing file.

## Overview

Use a collection for records that are looked up and filtered, not searched by meaning: tickets, orders, a user's preferences. Each item is one JSON object under a key unique in its collection. A [document](./documents.md) or a [memory](./memories.md) is the right home for text that should be found by similarity.

> See the [Permissions Reference](../permissions.md) for the IAM action strings for this module.

## Data Model

### Collection

| Field | Type | Description |
| --- | --- | --- |
| `id` | string | Public identifier prefixed with `coll_` |
| `project_id` | string | The project the collection belongs to |
| `name` | string | Unique within the project |
| `schema` | object \| null | A JSON Schema every item's `data` must satisfy, stored as written |
| `created_at` | string | ISO 8601 creation timestamp |
| `updated_at` | string | ISO 8601 last-updated timestamp |

### Item

| Field | Type | Description |
| --- | --- | --- |
| `collection_id` | string | The collection holding the item |
| `key` | string | 1–256 letters, digits and `. _ : @ -`, starting with a letter or digit; unique in the collection |
| `data` | object | The item's JSON object, at most 64 KB serialized. Stored as `jsonb`, so key order is not kept |
| `tags` | object | String key-value pairs; see [Tags](#tags) |
| `system_tags` | object | Keys only the platform and an unrestricted credential write; the operator's keys are accepted on create and update — see [IAM — System tags](iam.md#system-tags) |
| `version` | integer | Starts at `1`; every write bumps it |
| `created_at` | string | ISO 8601 creation timestamp |
| `updated_at` | string | ISO 8601 last-updated timestamp |

An item has no `actor_id`: link one as `data.actor_id`, or as a tag when a policy should scope by it.

## Key Concepts

### Put, merge, delete

[`PUT /api/v1/collections/{collection_id}/items/{key}`](/docs/api/collections/put-collection-item) creates the item (`201`) or replaces its `data` (`200`). [`PATCH /api/v1/collections/{collection_id}/items/{key}`](/docs/api/collections/update-collection-item) applies a JSON Merge Patch (RFC 7386) to `data`: an object merges key by key, `null` removes a key, any other value replaces it. Both replace `tags` when the body carries them and leave them alone when it does not; `null` clears them.

### Optimistic concurrency

A write states the version it read as `If-Match` or `expected_version`; an item at another version refuses it with `409 VERSION_CONFLICT` and `meta.current_version`. Without one, concurrent writes to one item still serialize, and the loser is refused the same way. A precondition on a free key is `404`: it names a version of an item that does not exist. This is the one-item form of a playbook case's [acting only on what was read](./playbooks.md#acting-only-on-what-was-read). See [Concurrent Writes](../advanced/concurrent-writes.md).

### Several items in one transaction

[`POST /api/v1/collections/transact`](/docs/api/collections/transact-collection-items) applies up to 25 operations on items of one project's collections, all or none. An operation that is refused leaves every item as it was, and the error names it in `meta.operation_index`.

| `type` | Writes | `expected_version` |
| --- | --- | --- |
| `create` | A new item; a key that holds one is `409 VERSION_CONFLICT` | Refused |
| `put` | Creates the item or replaces its `data` | Optional |
| `patch` | Merges into its `data` | Optional |
| `delete` | Removes it | Optional |
| `check` | Nothing: the item must be at the version | Required |

- An item appears once in a batch.
- An item that changes while the batch is being applied refuses it with `409 VERSION_CONFLICT`, even with no `expected_version`: read again and resend.
- To make a resend safe, include a `create` under a key naming the change: once the batch is stored, the same batch is refused.
- `results` answers one entry per operation, in the order sent, with the item as the batch left it (`null` for a `delete`).

### Schema

A collection's `schema` is compiled when it is written, so one that cannot compile is `400` rather than stored. An `$id` names one subschema only: two different ones under the same `$id` do not compile, wherever they are. Every put and merge is judged against it (`400 VALIDATION_FAILED`, naming the failing field). Changing the schema governs the next write of each item; stored items are not re-judged.

### Filtering

[`GET /api/v1/collections/{collection_id}/items`](/docs/api/collections/list-collection-items) returns items in key order, at most 100 a page.

- `?data=` is the [structured filter grammar](./documents.md#metadata-filters) over `data`, as JSON: equality and `in` are answered by a GIN index; `gt`, `gte`, `lt`, `lte` work on any top-level field.
- `?tags=key:value` narrows by tags.

A listing runs under a statement timeout (`COLLECTION_QUERY_TIMEOUT_MS`); one that runs past it is `422 QUERY_TIMEOUT`. Add an equality condition so the index narrows what a range is evaluated on.

### Tags

Items carry `tags`, read and written through [`GET /api/v1/collections/{collection_id}/items/{key}/tags`](/docs/api/collections/get-collection-item-tags) and its `PUT` and `PATCH`, and filtered with `?tags=`. A tag write bumps the item's `version`.

### Storage

Item bytes (`data`, `key`, `tags`) count toward the project's [`gb_day`](./usage.md#storage-metering) sample, and a `storage_bytes` [quota](./quotas.md#storage-enforcement) refuses a put or merge over the cap with `409 QUOTA_STORAGE_EXCEEDED`; a batch is judged on the sum of its items. Reads are not billed; a project `requests` [quota](./quotas.md) bounds their rate with `429 QUOTA_EXCEEDED`.

## Access Rules

- Collection routes authorize against `srn:project/<project>/collection/<id>`.
- An item is named under its collection, `srn:project/<project>/collection/<id>/collection_item/<key>`, so a grant or `Deny` on the collection reaches its items and never the same key in another collection. An item route checks the action on the item's name, with its tags as `iam:ResourceTag/<key>`; a listing compiles that check into the query, so it returns exactly the items the caller may read by key. A listing reaching no item answers as a read of the collection: `404` or `403`, or an empty page to a caller who may read the collection.
- A write is judged against the tags the item holds and the tags it will hold, so a principal scoped by tag cannot move an item into or out of its scope.
- A batch has no action of its own: each operation is authorized as its single-item route is (`create` and `put` as `collections:PutCollectionItem`, `patch` as `collections:UpdateCollectionItem`, `delete` as `collections:DeleteCollectionItem`, `check` as `collections:GetCollectionItem`), and one refused operation refuses the batch. An agent's [`builtin` tool](./tools.md#actions-an-agent-may-not-be-given) may not be bound to it.
- A read the caller may not make answers `404`, unless another read they hold already shows them the resource: a caller who may list a collection's items but not get one is refused `403 FORBIDDEN`, naming the action and `denied_by`.

To confine a principal to one actor's items, grant the collections and deny the items tagged for anyone else (a grant on a collection reaches its items):

```json
{
  "statement": [
    {
      "effect": "Allow",
      "action": ["collections:*"],
      "resource": ["srn:project/proj_V1StGXR8Z5jdHi6B/collection"]
    },
    {
      "effect": "Deny",
      "action": ["collections:*"],
      "resource": ["srn:project/proj_V1StGXR8Z5jdHi6B/collection/*/collection_item"],
      "condition": { "StringNotEquals": { "iam:ResourceTag/actor_id": "actor_V1StGXR8Z5jdHi6B" } }
    }
  ]
}
```

## Configuration

| Environment Variable | Required | Description |
| --- | --- | --- |
| `COLLECTION_QUERY_TIMEOUT_MS` | No | Statement timeout of an item listing, in milliseconds (default `5000`) |

## Examples

### Create a collection

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine create-collection --project-id proj_V1StGXR8Z5jdHi6B --name support-tickets
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data } = await naturaliEngine.collections.createCollection({
  body: { project_id: 'proj_V1StGXR8Z5jdHi6B', name: 'support-tickets' },
});
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST "$NATURALI_ENGINE_BASE_URL/api/v1/collections" \
  -H "Authorization: Bearer $NATURALI_ENGINE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"project_id":"proj_V1StGXR8Z5jdHi6B","name":"support-tickets"}'
```

</TabItem>
</Tabs>

### Write an item

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine put-collection-item \
  --collection-id coll_V1StGXR8Z5jdHi6B \
  --key ticket-1042 \
  --data '{"status":"open","priority":2}' \
  --tags '{"actor_id":"actor_V1StGXR8Z5jdHi6B"}'
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data } = await naturaliEngine.collections.putCollectionItem({
  path: { collection_id: 'coll_V1StGXR8Z5jdHi6B', key: 'ticket-1042' },
  body: {
    data: { status: 'open', priority: 2 },
    tags: { actor_id: 'actor_V1StGXR8Z5jdHi6B' },
  },
});
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X PUT "$NATURALI_ENGINE_BASE_URL/api/v1/collections/coll_V1StGXR8Z5jdHi6B/items/ticket-1042" \
  -H "Authorization: Bearer $NATURALI_ENGINE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"data":{"status":"open","priority":2},"tags":{"actor_id":"actor_V1StGXR8Z5jdHi6B"}}'
```

</TabItem>
</Tabs>

### Write several items in one transaction

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine transact-collection-items --operations '[
  {"type":"put","collection_id":"coll_V1StGXR8Z5jdHi6B","key":"ticket-1042","data":{"status":"closed"},"expected_version":1},
  {"type":"create","collection_id":"coll_V1StGXR8Z5jdHi6B","key":"ticket-1042.closed","data":{"by":"ana"}}
]'
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data } = await naturaliEngine.collections.transactCollectionItems({
  body: {
    operations: [
      {
        type: 'put',
        collection_id: 'coll_V1StGXR8Z5jdHi6B',
        key: 'ticket-1042',
        data: { status: 'closed' },
        expected_version: 1,
      },
      {
        type: 'create',
        collection_id: 'coll_V1StGXR8Z5jdHi6B',
        key: 'ticket-1042.closed',
        data: { by: 'ana' },
      },
    ],
  },
});
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST "$NATURALI_ENGINE_BASE_URL/api/v1/collections/transact" \
  -H "Authorization: Bearer $NATURALI_ENGINE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"operations":[{"type":"put","collection_id":"coll_V1StGXR8Z5jdHi6B","key":"ticket-1042","data":{"status":"closed"},"expected_version":1},{"type":"create","collection_id":"coll_V1StGXR8Z5jdHi6B","key":"ticket-1042.closed","data":{"by":"ana"}}]}'
```

</TabItem>
</Tabs>

### Filter items

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine list-collection-items \
  --collection-id coll_V1StGXR8Z5jdHi6B \
  --data '{"status":"open","priority":{"gte":2}}'
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data } = await naturaliEngine.collections.listCollectionItems({
  path: { collection_id: 'coll_V1StGXR8Z5jdHi6B' },
  query: { data: JSON.stringify({ status: 'open', priority: { gte: 2 } }) },
});
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -G "$NATURALI_ENGINE_BASE_URL/api/v1/collections/coll_V1StGXR8Z5jdHi6B/items" \
  --data-urlencode 'data={"status":"open","priority":{"gte":2}}' \
  -H "Authorization: Bearer $NATURALI_ENGINE_TOKEN"
```

</TabItem>
</Tabs>
