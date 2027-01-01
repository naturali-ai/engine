---
description: "Hard, fail-closed enforcement of request rates, token/cost budgets and the stored corpus per project, API key, agent, or end user in naturali engine."
---

import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';

# Quotas

Project- and organization-scoped caps that block traffic once an aggregate limit is exceeded.

## Overview

A quota compares an aggregate to a limit and blocks when it is breached: cost control, not authorization. [Usage metering](./usage.md) answers "what did this cost?", [Guardrails](./guardrails.md) "may this one tool call execute?", a quota "has this scope exceeded its cap?".

Five metrics measure a **flow** (accumulates inside a window, empties when it rolls) and breach with `429 QUOTA_EXCEEDED`. `storage_bytes` measures a **stock** (what the project holds right now) and breaches with `409 QUOTA_STORAGE_EXCEEDED` (see [Storage enforcement](#storage-enforcement)).

| Metric | Enforced |
| --- | --- |
| `requests` | Koa middleware after authentication; counts **API-key-authenticated requests only** ([an organization's](#organization-request-quota) also counts actor access tokens') and blocks the request that pushes the counter past the limit. JWT-user (interactive) requests are never counted or blocked, which removes the admin-lockout hazard |
| `tokens`, `cost_usd` | Pre-generation check: the current window's usage is aggregated from the [usage meter](./usage.md) and compared to the limit |
| `storage_bytes` | The corpus write paths |
| `runs` | Before every generation and every tool execution, and with `count_searches` every direct knowledge search (see [Run enforcement](#run-enforcement)) |
| `units` | When your app reports an event of its own, or one more of [what a subscriber holds](#units-held-now) (see [Unit enforcement](#unit-enforcement)) |

### Which project a request counts against

A `requests` quota counts within one project, an [organization's](#organization-request-quota) in each of its projects, so every counted request needs exactly one project:

| Key | Project attributed | When |
|---|---|---|
| Project-scoped | The key's bound project | Before routing — no handler work is spent on a request the quota rejects |
| Unscoped (no bound project) | The project the route resolved **and authorized** | At the route's own permission check, before it writes anything |

Unscoped attribution waits for authorization so a caller cannot burn an unrelated project's quota by naming its public id; a denied request increments nothing. One request counts once, however many permission checks the handler makes.

- **Background drives are exempt.** Self-calls a durable run or a workflow-dispatched agent makes under its [stored authority](./orchestrations.md#durable-background-execution) are not counted, even though that authority names the starting API key; they continue a request already counted on arrival.
- **The control-plane key is exempt.** A request made with an admin's API key that is bound to no project and carries no policies of its own is operator traffic: it is neither counted against the project it reads nor refused by that project's quota. A key bound to a project is counted whoever minted it, and so is an admin key with attached policies.
- **Residual exemption.** A request resolving to *no single* project is not counted: an unscoped key listing across every project it can reach (no `project_id` filter, or several projects accessible). Pass a `project_id`, bind the key to a project, or use `tokens`/`cost_usd` quotas, which aggregate from the usage meter.
- **Capping one specific unscoped key** is not possible: an `api_key`-scope `scope_ref` must name a key in the quota's project. Use a null-`scope_ref` `api_key` quota (or a `project` quota).

Except for actor access tokens, counting scope mirrors [API-request metering](./usage.md#api-request-metering) exactly.

> See the [Permissions Reference](../permissions.md) for the IAM action strings for this module.

## Related Tutorials

- [Cap Spend Per End User - Step 7 (One quota, one budget per end user)](/docs/tutorials/cap-spend-per-end-user#step-7--one-quota-one-budget-per-end-user)
- [Cap Spend Per End User - Step 8 (One user is blocked, the other is not)](/docs/tutorials/cap-spend-per-end-user#step-8--one-user-is-blocked-the-other-is-not)
- [Cap Spend Per End User - Step 11 (Observe before you enforce)](/docs/tutorials/cap-spend-per-end-user#step-11--observe-before-you-enforce)

## Data Model

| Field           | Type    | Description                                                                       |
| --------------- | ------- | --------------------------------------------------------------------------------- |
| `id`            | string  | Public identifier (e.g. `quota_…`)                                                |
| `project_id`    | string  | ID of the owning project; `null` for an [organization quota](#organization-storage-quota) |
| `scope`         | string  | `project` \| `api_key` \| `agent` \| `actor` \| `actor_group` \| `organization` \| `ai_provider` |
| `scope_ref`     | string  | Public id of the api key / agent / [actor](./actors.md) / [actor group](./actor-groups.md) / [organization](./organizations.md) / [AI provider](./ai-providers.md); `null` = all entities of that scope type (for `actor`, one budget *per* actor — see [Actor scope](#actor-scope); for `actor_group`, one *per* group — see [Actor group scope](#actor-group-scope)) |
| `metric`        | string  | `requests` \| `tokens` \| `cost_usd` \| `storage_bytes` \| `runs` \| `triggers` \| `channels` \| `units` |
| `unit`          | string  | The event a `units` quota counts, such as `case` (see [Unit enforcement](#unit-enforcement)); `null` on every other metric |
| `per_key`       | boolean | Whether a `units` quota holds each `key` its reports name to `limit` apart (see [Units of each key](#units-of-each-key)); defaults to `false`, and `true` is `400` on every other metric |
| `count_searches` | boolean | Whether a `runs` quota also counts direct [knowledge searches](#searches-as-runs); defaults to `false`, and `true` is `400` on every other metric. `PATCH` changes it |
| `window`        | string  | `rolling_1m` \| `rolling_1h` \| `rolling_24h` \| `calendar_month` \| `current` (`storage_bytes`, `triggers` and `channels`, which take no other — see [Storage enforcement](#storage-enforcement), [Trigger enforcement](#trigger-enforcement), [Channel enforcement](#channel-enforcement) — and `units`, for [what is held now](#units-held-now)) |
| `limit`         | number  | The cap (> 0); bytes for `storage_bytes`, runs for `runs`, triggers for `triggers`, active channels for `channels`, units for `units` |
| `mode`          | string  | `enforce` (block with `429`, or `409` for `storage_bytes`) \| `monitor` (observe and report, never block — see [Monitor mode](#monitor-mode)) |
| `meter_type`    | string  | The meter a `cost_usd` cap answers for (see [Meter scope](#meter-scope)); `null` = every priced meter |
| `provider_system_tags` | object | A `cost_usd` cap counts only providers whose system tags carry a listed value (see [Provider scope](#provider-scope)); `null` = every provider |
| `exclude_provider_system_tags` | object | Providers whose system tags carry a listed value are left out of a `cost_usd` cap; `null` = none |
| `on_unpriced`   | string  | `block` \| `allow` — what an `enforce` `cost_usd` quota does over a pricing blackout (see [Unpriced usage](#unpriced-usage)). Defaults to `block`; `null` for metrics with no pricing dependency |
| `current_usage` | object  | Current fixed-window usage for `requests` and `runs` (`window_key`, `count`, `resets_at`), the window's total for `tokens`, `cost_usd` and `units` (what the check compares to `limit`; US dollars for `cost_usd`, over the projects, agent and providers the quota counts), the count for `triggers`, `channels` and the units held for a `current` `units` quota, and for `storage_bytes` the bytes the project, or every project of the organization, stored at its last [storage snapshot](./usage.md#storage-metering): what a refusal's `current_bytes` (or, for an organization, `used`) adds the refused write to (`window_key: current`, `resets_at: null`); `null` for an `actor` or `actor_group` quota without `scope_ref` (one budget per actor or group), for a [`per_key`](#units-of-each-key) one (one per key), for an `organization` `requests` quota (one count per project), `null` in list responses, and `null` to a request that [serves an actor](./actors.md#work-an-actors-turn-starts) unless the quota is an `actor` one whose `scope_ref` is that actor |
| `created_at`    | string  | ISO 8601 creation timestamp                                                       |
| `updated_at`    | string  | ISO 8601 last-updated timestamp                                                   |

Identity is `(project_id, scope, scope_ref, metric, unit, per_key, window, meter_type)` plus the provider selector; a duplicate returns `409 QUOTA_CONFLICT`, and of concurrent creates of one quota exactly one succeeds. An organization quota's identity is `(organization, metric, window)` plus the provider selector. `scope_ref` must reference an api key / agent / actor / actor group in the same project, or an AI provider of the project or shared with it, at create time; it is a soft reference: when the entity is deleted the quota goes inert (not cascade-deleted), still visible and deletable.

## Key Concepts

### Scope × metric validity

A quota is accepted only for a scope the metric can be aggregated by; anything else is `400`, never a silent no-op.

| Metric | Valid scopes |
| --- | --- |
| `requests` | `project`, `api_key`, `organization` |
| `tokens` | `project`, `agent`, `actor`, `actor_group` |
| `cost_usd` | `project`, `agent`, `actor`, `actor_group`, `organization`, `ai_provider` |
| `storage_bytes` | `project`, `organization` |
| `runs` | `project`, `organization` |
| `triggers` | `project`, `organization` |
| `channels` | `project`, `organization` |
| `units` | `project`, `actor`, `actor_group` |

Each metric is scoped by what measures it: the request middleware sees API key and project, not agent or end user; the [usage meter](./usage.md) carries project, agent, end user and actor group, not API key; the [storage snapshot](./usage.md#storage-metering) measures each project's footprint, which an `organization` quota sums; a reported unit names its actor and its group.

`window` is validated both ways: `storage_bytes`, `triggers` and `channels` accept only `current`, `units` accepts it beside the time windows, and every other metric refuses it.

### Organization request quota

A `requests` quota with `scope: organization` applies its `limit` to **each project** of the [organization](./organizations.md) `scope_ref` names, separately; the projects are never summed. A project past `limit` in the window is refused on its own count, while the organization's other projects go on.

- **`enforce`**, the default, refuses the request that pushes the project's count past `limit` and those after it until the window resets, before it writes anything. **`monitor`** counts the same requests and refuses none. `PATCH` switches between them.
- **The refusal is the deployment's.** Unregistered, it is `429 QUOTA_EXCEEDED`. A deployment registers `organization_requests_refusal` in the IAM registrations file, in the shape of [`organization_storage_refusal`](#organization-storage-quota). Either way it carries `Retry-After`, the seconds until the window resets, and `meta` carries `used`, `limit`, `metric`, `window` and `resets_at`, and names no quota. A project's own `requests` breach answers first.
- **What it counts**: every request [a project's own `requests` quota counts](#which-project-a-request-counts-against), [event trigger firings](./triggers.md) included, plus every request made with an [actor access token](./actor-tokens.md), counted against the token's project on arrival. An actor token's request counts in no `project` or `api_key` quota and in no [API-request meter](./usage.md#api-request-metering). A signed-in user's request is neither counted nor refused. A request that cannot be counted is let through.
- **One notice per project and window**: the first request past `limit` fires `quotas.exceeded` in its project, in both modes, and in `monitor` writes the `quotas:MonitorBreach` audit entry there; the envelope's `project_id` names it and `observed_value` is the project's count. A notice that cannot be stored fires on the project's next request past `limit`; one cut short by a crash or an outage may be lost for that window.
- **`current_usage` is `null`**: there is no single count.
- Only an unrestricted credential writes one, as for the [organization storage quota](#organization-storage-quota).

### Token and cost enforcement

`tokens` and `cost_usd` quotas are checked **before a generation starts**, aggregating the current window from the [usage meter](./usage.md): `cost_usd` sums the priced event cost, `tokens` sums the billable token components (uncached input + output + cached; the non-billable `reasoning_tokens` detail is excluded). At or over the limit, the generation is blocked with `429 QUOTA_EXCEEDED` and nothing is metered for it. Session and conversation `generate` answer that `429` only with `wait=true`; a background call is accepted before the check.

A `cost_usd` quota with `scope: organization` sums every project of the [organization](./organizations.md) `scope_ref` names, and is checked with the project's own. Only an unrestricted credential writes one, as for the [organization storage quota](#organization-storage-quota). It may be `monitor`: its breach fires `quotas.exceeded` and writes the `quotas:MonitorBreach` audit entry in the project whose call crossed it. Its `enforce` breach is the deployment's refusal: unregistered, `429 QUOTA_EXCEEDED`; a deployment registers `organization_cost_refusal` in the IAM registrations file, in the shape of [`organization_storage_refusal`](#organization-storage-quota). Either way `meta` carries `used`, `limit`, `metric`, `window` and `resets_at`, and names no quota.

### Run enforcement

A `runs` quota counts one run per distinct `generation_id` plus one per `tool_execution` event in the window, from the [usage meter](./usage.md), whatever their outcome; a generation-less completion counts nothing. The count equals the rollup's [`totals.distinct.generations`](./usage.md#counting-entities) plus the `tool_execution` bucket's `event_count` (with [`count_searches`](#searches-as-runs), the `knowledge_search` bucket's too) over the same window, per project, summed.

- **Checked before every run**: every generation (REST, session, conversation, decider, orchestration and playbook nodes, triggers) before it reaches a model, and every tool execution, a tool-answered decision included, before it is sent. Work already running is refused at its next step.
- **At the limit, refused**: a window already holding `limit` runs refuses the next one with `429 QUOTA_EXCEEDED`, `meta.used` beside `limit`, and nothing is metered for it.
- **`current_usage.count`** is the window's runs.
- **`scope: organization`** sums every project of the [organization](./organizations.md) `scope_ref` names. A project deleted in the window keeps counting: its runs are carried into the organization's `runs` quotas at deletion. A project removed from the organization stops counting toward it; runs count where the project is now. Only an unrestricted credential writes one, as for the [organization storage quota](#organization-storage-quota).
- **An organization's `runs` quota may be `monitor`**: its breach fires `quotas.exceeded` and writes the `quotas:MonitorBreach` audit entry in the project whose run crossed it, once per window.
- **An organization's breach is the deployment's refusal.** Unregistered, it is `429 QUOTA_EXCEEDED`. A deployment registers `organization_runs_refusal` in the IAM registrations file, in the shape of [`organization_storage_refusal`](#organization-storage-quota). Either way `meta` carries `used`, `limit`, `metric`, `window` and `resets_at`, and names no quota.

#### Searches as runs

A `runs` quota with `count_searches: true` also counts one run per direct knowledge search, and refuses a search past `limit` as it refuses a generation: the same code, `meta` and, for an organization, the same registered refusal. Without it, a search is neither counted nor refused.

- **Direct** is a call to [`POST /api/v1/knowledge/search`](/docs/api/knowledge/search-knowledge) from outside naturali engine's own work: your backend, an MCP client, or the code behind one of your tools. Each is one [`knowledge_search`](./usage.md#knowledge-searches) event.
- **Never counted twice.** The retrieval ahead of a turn is part of its generation, and a `builtin` tool's `search-knowledge` is its tool execution; neither is a search of its own.
- **Not counted:** an orchestration's `knowledge` node and the playbook searches ([`POST /api/v1/playbooks/{playbook_id}/knowledge/search`](/docs/api/playbooks/search-playbook-knowledge), [`POST /api/v1/playbook-cases/{case_id}/knowledge/search`](/docs/api/playbooks/search-playbook-case-knowledge)).
- **Turning it on counts the whole open window**, the searches already made in it included, since every direct search is metered whether or not a quota counts it. Read the `knowledge_search` bucket first to see what it would add.

### Unit enforcement

A `units` quota caps events of **your own app**, which naturali engine cannot see: *"30 cases a month for the clinic"*. The quota names the event in `unit`, a lowercase name such as `case`, and your app reports each one with [`POST /api/v1/quotas/units`](/docs/api/quotas/report-quota-units).

- **Report before the work starts.** The report is the admission: `201` counts the units and the work may go on; past an `enforce` quota it is `429 QUOTA_EXCEEDED` with `meta.unit` and `meta.used`, and none of its `quantity` is counted. Reports of a project are serialized, so concurrent ones never pass the limit. A unit counted in a time window is not given back when its work fails.
- **`idempotency_key` is required**, in the body or as the `Idempotency-Key` header, and names the event within the project, such as your case's id. The same report sent again is `200` with the first one and counts nothing, even over a full quota or in a later window. The key sent with another unit, quantity, [`key`](#units-of-each-key), actor or group is `409 IDEMPOTENCY_KEY_REUSED`. A refused report leaves its key free, and so does a [released](#units-held-now) unit.
- **`actor_id` and `actor_group_id` say whose units they are**, and so which `actor` and `actor_group` quotas count them, besides the project's. With both, the actor must be a member of the group (`403 ACTOR_GROUP_MEMBERSHIP_REQUIRED`). A null `scope_ref` is one budget per actor or per group.
- **`monitor` lets the excess through** and counts it, which is what an overage charge reads: `excess` in [`GET /api/v1/quotas/units`](/docs/api/quotas/get-quota-units).
- **What is left**: [`GET /api/v1/quotas/units`](/docs/api/quotas/get-quota-units) answers each quota's `used`, `remaining` and `excess` for one actor, group or project, and `allowed`, whether `quantity` more would be counted now. It reserves nothing; only a report does.
- **Every unit reported is kept**, whether or not a quota names it, so a quota created later counts the units already reported in its window.
- A request that [serves an actor](./actors.md#work-an-actors-turn-starts) may neither report nor read units: your backend does.

### Units held now

With `window: current`, a `units` quota caps what a subscriber **holds**, not what it did: *"5 portfolios"*, whenever each was created. Your app keeps the count true:

| When | Call | `idempotency_key` |
| --- | --- | --- |
| A record is created | [`POST /api/v1/quotas/units`](/docs/api/quotas/report-quota-units), before creating it | The record's id |
| It is deleted | [`POST /api/v1/quotas/units/release`](/docs/api/quotas/release-quota-units), after deleting it | The same id |
| The app adopts the quota, or a release was lost | [`PUT /api/v1/quotas/units/holdings`](/docs/api/quotas/set-quota-unit-holdings) | Every id the subscriber holds, in `idempotency_keys` |

- **A refused report** is `429 QUOTA_EXCEEDED` with `meta.used` and no `resets_at` or `Retry-After`: a release clears it.
- **A release** frees the key, so the same record reported again counts again. A key that holds nothing, unknown or already released, is `200` with `released: false`, so a retry is safe. The report is kept with its `released_at`.
- **Holdings** state the whole set for one actor (what it holds outside any group), one group (whichever member each unit names) or, with neither, the units of no one. Missing keys are added as one unit each, absent ones released; the answer is `added`, `released`, `used` and each quota's `excess`. **No limit applies**, since the records exist. At most 10,000 keys, in a body of at most 1 MB. A key held by someone else, or of another unit, is `409 IDEMPOTENCY_KEY_REUSED`.
- **A time window is not refunded.** When any quota with a time window counts the unit for that subscriber, a release or holdings is `409 QUOTA_UNIT_WINDOWED` and changes nothing. To cap both, report two units: `portfolio` for what is held, `portfolio_created` for the month's.
- **A lowered `limit` keeps what is held** and refuses only new reports, until releases bring it back within. `excess` shows how far over it is.
- **`monitor` is a snapshot**: its `excess` is what is over the limit at this moment, so it is no basis for billing. Bill from a time window, or from your own records.
- **`quotas.exceeded`** fires once, and again after a release or holdings bring what is held back within `limit`, or `limit` changes.
- Units reported before the quota existed are held until released. Send the holdings of each subscriber when you create the quota.

### Units of each key

With `per_key: true`, a `units` quota caps each item a subscriber owns: *"100 wallets in each portfolio"*. The report names the item in `key`, your app's own id of it, and `limit` applies to each `key` apart, within the quota's scope.

- **`key` is opaque**: at most 255 characters, unique in the project, compared as it is and never read. A report without it, of a unit a `per_key` quota counts, is `400` naming `key`, in `monitor` mode too. Any report may name one, whatever quotas there are.
- **A limit per key and a total coexist**: `per_key` is part of the quota's identity. Both are checked on each report, and reports are serialized per project, so two keys never pass a total together.
- **The refusal** carries the key in `meta.key`; a total's carries none.
- **What is left** of one key is `?key=` on [`GET /api/v1/quotas/units`](/docs/api/quotas/get-quota-units). Without it, a `per_key` quota answers `used`, `remaining` and `excess` as `null`, and `allowed` is `false`.
- **`quotas.exceeded`** fires once per key and window, with the `key` beside `observed_value`. With `window: current`, a release or holdings that bring a key back within `limit` arm that key alone; a changed `limit` arms every key.

When the item itself is deleted, [`POST /api/v1/quotas/units/release`](/docs/api/quotas/release-quota-units) with `unit` and `key` releases all of its units at once, whichever actors and groups they were reported for. It answers the total `quantity`. When a time window counts any of them, it is `409 QUOTA_UNIT_WINDOWED` and none is released. `idempotency_key` sent with them is `400`.

[`PUT /api/v1/quotas/units/holdings`](/docs/api/quotas/set-quota-unit-holdings) states one of three things, and releases only what is absent from it:

| Body | States | Leaves as it is |
| --- | --- | --- |
| `keys`, a list of `{ key, idempotency_keys }` | Everything the subscriber holds of the unit, such as 300 wallets in 40 portfolios | Nothing: a key left out is released, and so are units of no key |
| `key` and `idempotency_keys` | The units of that key | Every other key |
| `idempotency_keys` alone | The units of no key; `400` naming `key` when a `per_key` quota counts the unit | Every keyed unit |

With `keys`, a unit held of another key moves to the one stated: it is released, and added as one unit. In the other two forms it is `409 IDEMPOTENCY_KEY_REUSED`. The limits of [holdings](#units-held-now) are of the whole request: 10,000 idempotency keys over every key.

### Trigger enforcement

A `triggers` quota caps how many [triggers](./triggers.md) exist, whatever their type or `active` flag. It takes `window: current` and is always `enforce` (`monitor` is `400`).

- **Checked at every trigger create**: [`POST /api/v1/triggers`](/docs/api/triggers/create-trigger), a [formation](./formations.md) apply and a `builtin` tool all insert through one gate. The count and the insert are serialized per project and per organization, so concurrent creates never pass the limit.
- **At the limit, refused**: a project already holding `limit` triggers refuses the next create with `429 QUOTA_EXCEEDED`, `meta.used` beside `limit` and no `Retry-After`. Deleting a trigger frees a slot.
- **`current_usage.count`** is the count, `window_key` `current` and `resets_at` `null`.
- **`scope: organization`** sums every project of the [organization](./organizations.md) `scope_ref` names, archived ones included. A deleted project's triggers go with it and stop counting. Only an unrestricted credential writes one, as for the [organization storage quota](#organization-storage-quota).
- **An organization's breach is the deployment's refusal.** Unregistered, it is `429 QUOTA_EXCEEDED`. A deployment registers `organization_triggers_refusal` in the IAM registrations file, in the shape of [`organization_storage_refusal`](#organization-storage-quota). Either way `meta` carries `used`, `limit` and `metric`, and names no quota.

### Channel enforcement

A `channels` quota caps how many [channels](./channels.md) are `active`; a disabled one does not count. It takes `window: current` and is always `enforce` (`monitor` is `400`).

- **Checked before the provider is asked**: [`POST /api/v1/channels`](/docs/api/channels/create-channel), [`PATCH /api/v1/channels/{channel_id}`](/docs/api/channels/update-channel) turning a disabled channel on, a [formation](./formations.md) apply and a `builtin` tool cross one gate, before a credential is acquired. The count and the write are serialized per project and per organization, so concurrent writes never pass the limit.
- **At the limit, refused** with `429 QUOTA_EXCEEDED`, `meta.used` beside `limit` and no `Retry-After`. Disabling or deleting a channel frees a slot. A project over a lowered limit keeps its active channels, and edits them.
- **`current_usage.count`** is the active channels, `window_key` `current` and `resets_at` `null`.
- **`scope: organization`** sums every project of the [organization](./organizations.md) `scope_ref` names, as for [triggers](#trigger-enforcement). Unregistered, its breach is `429 QUOTA_EXCEEDED`; a deployment registers `organization_channels_refusal` in the IAM registrations file, in the shape of [`organization_storage_refusal`](#organization-storage-quota).

### Storage enforcement

`storage_bytes` caps what a project **holds**: [files](./files.md), document chunks (text *and* vector), memories, [collection](./collections.md) items and the [evaluations](./evaluations.md) corpus, all [metered](./usage.md#storage-metering). No other metric bounds them.

| | Flow metrics | `storage_bytes` |
| --- | --- | --- |
| `window` | a fixed window | `current` |
| Aggregate | events inside the window | the project's footprint |
| Breach | `429 QUOTA_EXCEEDED` | `409 QUOTA_STORAGE_EXCEEDED` |
| `Retry-After` | seconds until the window resets | not sent |
| What clears it | the window rolling | deleting stored content |
| `current_usage` | the window's count or total | the footprint at the last snapshot |

As with [`QUOTA_UNENFORCEABLE`](#unpriced-usage), waiting is no remedy, so `409` and no `Retry-After`. `meta` carries `current_bytes` beside `limit`, no `resets_at`:

```json
{
  "error": {
    "code": "QUOTA_STORAGE_EXCEEDED",
    "message": "Storage quota quota_V1StGXR8Z5jdHi6B exceeded: the project stores more than its 5000000000-byte limit.",
    "meta": {
      "quota_id": "quota_V1StGXR8Z5jdHi6B",
      "metric": "storage_bytes",
      "limit": 5000000000,
      "current_bytes": 5241041920
    }
  }
}
```

#### Where the cap acts

Enforced on the caller-facing corpus writes before anything is written, so a refusal leaves nothing half-written:

| Path | Delta counted |
| --- | --- |
| [`POST /api/v1/files/upload`](/docs/api/files/upload-file), [`/upload/base64`](/docs/api/files/upload-file-base-64), [`/upload/{token}`](/docs/api/files/upload-file-with-token) | the uploaded bytes |
| [`POST /api/v1/files`](/docs/api/files/create-file) | the declared `size` — metadata-only, but it is what the meter sums for the row |
| [`POST /api/v1/documents`](/docs/api/documents/create-document) | the `content` bytes |
| [`POST /api/v1/documents/ingest`](/docs/api/documents/ingest-document), [`POST /api/v1/documents/{document_id}/ingest`](/docs/api/documents/reingest-document) | none — the source file is already stored and measured; what ingestion adds is chunk text and vectors, produced after the response |
| [`POST /api/v1/memories`](/docs/api/memories/create-memory) | the `content` bytes |
| [`PATCH /api/v1/documents/{document_id}`](/docs/api/documents/update-document), [`PUT /api/v1/memories/{memory_id}`](/docs/api/memories/update-memory) with `content` | the new `content` bytes; an edit without `content` is not checked |
| [`POST /api/v1/documents/{document_id}/versions/{version}/restore`](/docs/api/documents/restore-document-version) | the restored `content` bytes |
| [`PUT /api/v1/collections/{collection_id}/items/{key}`](/docs/api/collections/put-collection-item) | the serialized `data` |
| [`POST /api/v1/datasets/{dataset_id}/items`](/docs/api/evaluations/create-dataset-item), [`/items/from-generation`](/docs/api/evaluations/create-dataset-item-from-generation) | the serialized `input`, `expected_output` and `metadata` |
| [`POST /api/v1/playbook-cases/{case_id}/nodes/{node}/exports`](/docs/api/playbooks/export-playbook-case-node) | the rendered file's bytes; a refusal fails the export with the error |

The `file`, `document`, `memory` and `dataset_item` [formation](./formations.md) resources are held to the same cap, and so is a `document` or `memory` update that carries `content`.

**Writes driven from inside a generation or run are exempt**, since a refusal would leave the turn or run half persisted: [conversation](./conversations.md) messages (each a `Document` with chunks and embeddings), memories from the `write_memory` tool, and [`eval_results`](./evaluations.md) rows. The cap bounds deliberate ingest; `monitor`-mode data says whether that is enough.

#### Measured against the last snapshot

The footprint is the newest [`storage` event](./usage.md#storage-metering) plus the request's own delta, never a live scan (which joins every chunk row through documents and files). The cap accepts **up to a day of staleness**; a burst inside one day spends against a figure that has not heard of it.

- **A never-metered project is measured on its delta alone**: an upload larger than the whole cap is refused; everything smaller is admitted until the first snapshot.
- **The cap is approximate on the way up.** Chunks and vectors weigh several times the source text ([`chunk_count` and `gb_day`](./usage.md#storage-metering)) and are not in the delta. Size the cap for the footprint you will hold, not the byte the refusal fires on.

**A capped-out project is wedged** until a human removes something. Ship a cap in `monitor` mode first.

#### Recovering

Delete content ([files](./files.md), [documents](./documents.md), [memories](./memories.md), [dataset items](./evaluations.md)); deletes are never refused and the next snapshot clears the breach. Raising the cap with [`PATCH /api/v1/quotas/{quota_id}`](/docs/api/quotas/update-quota) or switching to `monitor` clears it immediately. A **re-ingest is refused too**: it can grow the corpus.


#### Organization storage quota

A `storage_bytes` quota with `scope: organization` caps every project of the [organization](./organizations.md) `scope_ref` names **together**: the newest [`storage` event](./usage.md#storage-metering) of each project in it, summed, plus the request's own delta. It acts on every path in [Where the cap acts](#where-the-cap-acts) in any of those projects, formations included, except dataset items: the evaluations corpus counts toward the footprint, and the organization's cap refuses none of its writes. A project's own `storage_bytes` quota is checked first and answers with its own breach.

- **Only an unrestricted credential** creates, reads, updates and deletes one: [`POST /api/v1/quotas`](/docs/api/quotas/create-quota) with `scope: organization`, `scope_ref` the organization and no `project_id`. Any other credential, the organization's own keys and its projects' keys included, is `403` on a write and `404` on a read, and its lists leave it out. A [formation](./formations.md) cannot declare one.
- **Always `enforce`**: it has no project to deliver a `quotas.exceeded` event or a monitor audit entry in, so `mode: monitor` is `400` (an organization's [`requests`](#organization-request-quota), [`runs`](#run-enforcement) and [`cost_usd`](#token-and-cost-enforcement) quotas take it).
- **The refusal is the deployment's.** Unregistered, a breach is `409 QUOTA_STORAGE_EXCEEDED`. A deployment registers its own in the IAM registrations file, beside [`denial_codes`](./iam.md):

```json
{
  "organization_storage_refusal": {
    "code": "PLAN_LIMIT_REACHED",
    "status": 403,
    "hint": "Move to a plan with more storage.",
    "meta": { "resource": "storage" }
  }
}
```

`organization_wallet_refusal` takes the same shape for a [spend binding](./spend-bindings.md#refusing-spend)'s refusal. `code` is a new code, `status` a `4xx`, and `meta` string values added to the refusal's own. Either way `meta` carries `used` (the organization's footprint plus the delta), `limit` and `metric`, and names no quota:

```json
{
  "error": {
    "code": "PLAN_LIMIT_REACHED",
    "message": "The organization stores more than its 5000000000-byte limit.",
    "hint": "Move to a plan with more storage.",
    "meta": {
      "resource": "storage",
      "metric": "storage_bytes",
      "limit": 5000000000,
      "used": 5241041920
    }
  }
}
```

### Unpriced usage

Usage events carry `cost_usd: null` when no [price-book](./usage.md#pricing) row covers them and contribute `0` to a `cost_usd` aggregate (`tokens` sums component quantities, always recorded). A window that metered usage and priced **none** of it aggregates to `0` and can never fire; an `enforce` quota then follows `on_unpriced`:

- **`block`** (default): new generations are refused with `409 QUOTA_UNENFORCEABLE`.
- **`allow`**: they pass; availability over containment, recorded on the quota.

```json
{
  "error": {
    "code": "QUOTA_UNENFORCEABLE",
    "message": "Cost quota qta_... cannot be enforced: the current window metered usage but priced none of it.",
    "meta": {
      "quota_id": "qta_...",
      "metric": "cost_usd",
      "limit": 25,
      "window": "calendar_month",
      "unpriced_rows": [
        { "provider": "openai", "model": "gpt-4o", "component": "input_tokens" },
        { "provider": "openai", "model": "gpt-4o", "component": "output_tokens" }
      ]
    }
  }
}
```

Verdict rules:

- A **blackout** is at least 3 metered events in the window, none priced. One or two all-unpriced events pass (the exception below still files), so a fresh window's first event landing on one unpriced model does not stop a mostly-priced project at every boundary.
- A **partly** priced window never refuses (that would block the generation that lands the first priced event, making the cap unrecoverable) but is always **reported**: a priced model A beside an unpriced model B reads A's spend alone, so a `$100` cap passes while `$530` is spent.
- `unpriced_rows` lists the distinct `(provider, model, component)` the window metered and no price row covered, capped at 10, so no trip through the [rollup](./usage.md#aggregation) is needed. Zero-quantity components and non-billable details are left out. Rows are per **component**, not per event, which exposes a **partly priced event**: a model priced for input but not output tokens carries a real `cost_usd` that understates itself; `output_tokens` in `unpriced_rows` shows it.
- The verdict reads the [`llm_tokens`](./usage.md#meter-types-and-components) meter alone, while the guarded aggregate sums **every** priced meter the [meter scope](#meter-scope) admits. Platform meters such as `compute_execution` are priced by the operator from a `naturali-engine` SKU; counting them would let unpriced platform events refuse the first priced AI generation, or a priced platform event mask a genuine AI blackout. A quota naming a **platform** meter therefore has no verdict: never a blackout, never the exception below. An `llm_tokens`-scoped quota is held to the verdict.
- [Embeddings](./embeddings.md#pricing-embeddings) are held out of the verdict: their rate is deployment configuration outside every price book tier, so counting them unpriced would refuse a cap no one in the project can satisfy, and counting them priced (an unset rate meters at `0`) would report the window measurable. Embedding spend still counts towards the aggregate and never appears in `unpriced_rows`.
- **No `Retry-After`, and no `quotas.exceeded` webhook**: no limit was reached. Configure the [price book](./usage.md#pricing) for the models in use, or set `on_unpriced` to `allow`.
- A quota reads a window the meter already wrote, so the generations that opened it ran. To refuse an unpriced model before it runs, set [`require_priced_model`](./projects.md#priced-models) on the project.
- **`monitor` mode never blocks**, whatever `on_unpriced` says; it gets the exception below and nothing else.
- `on_unpriced` is storable on `cost_usd` quotas only; elsewhere the write is `400`.

Whatever the posture, a `cost_usd` check that finds AI usage no price row covered files a `quota_unpriced` [exception](./exceptions.md) (severity `warning`) carrying the quota, its limit, the window's `llm_tokens` event count, how many were unpriced, and the same `unpriced_rows`, from the **first** unpriced row, so the triage item precedes any refusal. Blackout and partly-priced windows file the **same** item, deduped on the quota; `occurrence_count` is the number of generations that ran under it. An empty window files and refuses nothing.

A generation **in flight is never killed**, so a budget may overshoot by at most one generation. A `project` quota aggregates the whole project; an `agent` quota with a `scope_ref` only that agent; an `actor` quota only the end user behind the generation (see [Actor scope](#actor-scope)). The check reads the meter, not a separate counter, so quotas and usage never disagree.

The same check runs before every model call, not only agent generations: decider answers and built-in memory extraction match like a generation of their agent; [chat completions](./chats.md) and `llm_judge` scorers run no agent, so no `agent` quota refuses them. A chat completion made by a request that [serves an actor](./actors.md#work-an-actors-turn-starts), such as a `builtin` tool call of a session turn, is also held to that actor's `actor` and `actor_group` quotas; any other only to `project` quotas. A refused judge errors its item; a refused extraction proposes no memories.

[Embedding](./embeddings.md#metering) spend is refused by `project` quotas at the caller-facing entry points, with `429` before anything is written: [`POST /api/v1/embeddings`](/docs/api/embeddings/create-embeddings) billed to a project (and, for a request that serves an actor, by that actor's quotas), [`POST /api/v1/knowledge/search`](/docs/api/knowledge/search-knowledge) with a `query`, [`POST /api/v1/documents`](/docs/api/documents/create-document), [`POST /api/v1/documents/ingest`](/docs/api/documents/ingest-document), [`POST /api/v1/documents/{document_id}/ingest`](/docs/api/documents/reingest-document), [`POST /api/v1/memories`](/docs/api/memories/create-memory), a content edit ([`PATCH /api/v1/documents/{document_id}`](/docs/api/documents/update-document) or [`PUT /api/v1/memories/{memory_id}`](/docs/api/memories/update-memory) with `content`, [`POST /api/v1/documents/{document_id}/versions/{version}/restore`](/docs/api/documents/restore-document-version)) and the `document` and `memory` [formation](./formations.md) resources, created or updated. A refused `embedding_similarity` scorer errors its item. Embeddings a generation or run makes are exempt, the same line the [storage cap](#storage-enforcement) draws.

### Meter scope

A `cost_usd` quota sums every priced meter by default, so a newly priced platform meter would consume a cap set to bound *model* spend. `meter_type` names the meter a cap answers for:

```json
{
  "scope": "project",
  "metric": "cost_usd",
  "window": "calendar_month",
  "limit": 200,
  "meter_type": "llm_tokens"
}
```

- **Omitted** (`null`): every priced meter counts.
- **Named**, one of [`llm_tokens`, `compute_execution`, `api_request`, `storage`](./usage.md#meter-types-and-components): that meter alone. Any other value is `400` (it would aggregate `0` forever).
- Only `cost_usd` takes it; on any other metric the write is `400`.

`meter_type` is part of the quota's **identity**: an AI cap, a storage cap and an unscoped cap over the same scope and window are three distinct budgets. Immutable; replace the quota to change it.

### Provider scope

A `cost_usd` quota can count only some [AI providers](./ai-providers.md):

- **`scope: ai_provider`** caps one provider in the project: `scope_ref` names it, the project's own or one [shared](./shares.md) with it.
- **`provider_system_tags`** counts only providers whose [system tags](./ai-providers.md) carry a listed value under one of its keys, the shape of a [spend binding](./spend-bindings.md)'s `charges.provider_system_tags`.
- **`exclude_provider_system_tags`** leaves out providers whose system tags carry a listed value, so a cap can count every provider but the ones a deployment bills itself:

```json
{
  "scope": "organization",
  "scope_ref": "org_V1StGXR8Z5jdHi6B",
  "metric": "cost_usd",
  "window": "calendar_month",
  "limit": 50,
  "exclude_provider_system_tags": { "billing_class": ["platform"] }
}
```

- The selector applies to `project` and `organization` scope only; elsewhere the write is `400`.
- Such a quota sums only the spend of the providers it counts, and is checked **on every model call** to one of them, where the call names its providers: a generation, each internal step, a [chat completion](./chats.md), an evaluation judge. A route is refused when any target is counted. A call on any other provider is never refused by it.
- Spend on no provider (an embedding) counts toward no provider-targeted quota.
- The selector is part of the quota's **identity**, so a cap on every provider and a cap on some can share a scope and window. Immutable; replace the quota to change it.

### Actor scope

An `actor` quota caps one **end user** ([Actors](./actors.md)) regardless of agent: *"no single user costs me more than $5/month"*.

The end user is the one the generation is metered against, as in [usage attribution](./usage.md#end-user-attribution): its [session](./sessions.md)'s actor (or [the author of the message](./sessions.md#a-messages-author) that started the turn), the actor a [document ingest](./documents.md#ingesting-for-an-end-user) names with no session, the actor a [direct tool call](./tools.md#calling-a-tool-directly) serves, which is checked as a generation is, or the actor of a request that [serves one](./actors.md#work-an-actors-turn-starts) making a [chat completion](./chats.md) or an [embedding](./embeddings.md). So the actor enforced against is the actor billed. A generation with **no end user** (a direct API call, a [trigger](./triggers.md), an [orchestration](./orchestrations.md) node) or a session without `actor_id` matches no actor quota; cap that traffic with a `project` or `agent` quota.

#### `scope_ref: null` means one budget per actor

For `actor` scope a null `scope_ref` is **one budget per actor**, not a pooled total: *"every end user gets 100k tokens a month"*, and one user exhausting theirs blocks nobody else:

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine create-quota --project-id proj_ABC --scope actor \
  --metric tokens --window calendar_month --limit 100000
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data, error } = await naturaliEngine.quotas.createQuota({
  body: {
    project_id: 'proj_ABC',
    scope: 'actor',
    metric: 'tokens',
    window: 'calendar_month',
    limit: 100000,
  },
});
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST https://api.example.com/api/v1/quotas \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{
    "project_id": "proj_ABC",
    "scope": "actor",
    "metric": "tokens",
    "window": "calendar_month",
    "limit": 100000
  }'
```

</TabItem>
</Tabs>

Set a `scope_ref` to cap one named actor instead (a larger allowance, or throttling an abusive user).

:::note
This differs from `agent` scope, where a null `scope_ref` aggregates the whole project — a pooled all-actors total would duplicate a `project` quota.
:::

#### Webhook granularity

The `quotas.exceeded` webhook fires **once per window per quota**, not per actor: the first actor to breach fires it, later ones in that window are silent. Every actor is still blocked independently. To see who hit their cap, query the meter with `group_by=actor` (see [Usage](./usage.md)).

### Actor group scope

An `actor_group` quota caps what an [actor group](./actor-groups.md) spends as one: *"each customer gets 1M tokens a month, whoever uses them"*. It sums the usage of every call made [in the group's context](./actor-groups.md#the-group-a-call-acts-in), whichever member made it.

- `scope_ref: null` is **one budget per group**; a group id caps that group alone.
- Usage an actor makes outside any group counts toward no group, whatever groups the actor is in. A member of two groups spends each group's budget only in that group.
- Usage belongs to the group it was made in: a removed member's usage stays in the total.
- A call with no end user attributed to it, such as a [chat completion](./chats.md) by a request serving no actor or a memory rule's own extraction, counts toward no group, as it counts toward no actor.

It takes the same metrics, windows and modes as an `actor` quota, and the `quotas.exceeded` webhook fires [once per window per quota](#webhook-granularity), not per group.

### Windows and counters

For `requests`, rolling windows are fixed windows keyed by the truncated timestamp (`2026-07-07T12:31Z` for `rolling_1m`); `calendar_month` keys are `YYYY-MM`. Each `(quota, window)`, or `(quota, project, window)` for an [organization's](#organization-request-quota), is one row incremented with one atomic `UPDATE … RETURNING`, so counters are correct across replicas. Every request reaching the middleware increments it, including requests subsequently rejected.

- **Within a window the limit is exact at any concurrency**: increment and comparison are one statement.
- **Across a boundary the count resets, not decays**: a `rolling_1m` cap of 60 admits 60 requests at `12:00:59` and 60 more at `12:01:00`. Size the window for the burst you will absorb, or use a longer window with a proportionally larger limit.

### Precedence

When several quotas match, **every** `enforce` quota is checked and any breach blocks (fail closed). The most specific scope (`actor` > `actor_group` > `agent` > `api_key` > `project`) is reported in the error body; a more specific quota never loosens a broader one. The quotas of the [plan](./plans.md) the actor or group [subscribes](./subscriptions.md) to are checked beside them; a breach of one names its `subscription_id` and `plan_id` in place of `quota_id`.

### Breach contract

A **flow** breach returns HTTP `429` with a `Retry-After` header (seconds until the window resets) and the standard error body; a `storage_bytes` breach returns `409` with no `Retry-After` (see [Storage enforcement](#storage-enforcement)):

```json
{
  "error": {
    "code": "QUOTA_EXCEEDED",
    "message": "Quota exceeded for api_key key_V1StGXR8Z5jdHi6B.",
    "meta": {
      "quota_id": "quota_V1StGXR8Z5jdHi6B",
      "metric": "requests",
      "limit": 600,
      "window": "rolling_1m",
      "resets_at": "2026-07-07T12:32:00Z"
    }
  }
}
```

### quotas.exceeded webhook

Every breach fires `quotas.exceeded` **once per window** (an organization's `requests` quota: [once per project and window](#organization-request-quota); a `per_key` quota: [once per key and window](#units-of-each-key)), for `enforce` and `monitor` quotas alike; it is armed again when the window rolls or `limit` changes, raised or lowered (no hysteresis), and for a `units` quota of `current`, [when what is held fits again](#units-held-now). Take the notice as a signal, not a count: requests that breach at the same moment, or are counted after their window ended, may repeat it, and one that breaches while `limit` changes may use up the new `limit`'s notice. A `requests` quota that cannot be counted lets the request through, and the request's other quotas still apply. `data` is the quota as [`GET /api/v1/quotas/{quota_id}`](/docs/api/quotas/get-quota) answers it, plus the breached `window_key` and the `observed_value`, so a consumer can tell which [meter](#meter-scope) breached without a fetch. Subscribe a [webhook](./webhooks.md) to `quotas.exceeded` (or a wildcard).

An organization's `runs` quota fires in the project whose run crossed it; `data.scope_ref` names the organization and `observed_value` is the runs used.

A `storage_bytes` quota's `window_key` is the **snapshot's own UTC day**: one report per fresh measurement while a project stays over cap.

### Monitor mode

`mode: monitor` observes without blocking: a breach fires `quotas.exceeded` and lets the request, generation or corpus write through. Dry-run a cap, then flip `mode` to `enforce` via `PATCH`; the next breaching request is blocked. `enforce` quotas fire the same webhook beside the `429`.

A monitor breach leaves no trace on the request, so it also writes an [audit-log](./audit-log.md) entry with [each notice](#quotasexceeded-webhook): `action: quotas:MonitorBreach` (`principal_type`/`principal_id` null), the quota as resource, `detail.kind` `quota_monitor_breach` with metric, unit, key, meter scope, window, limit and observed value. `enforce` breaches need none: the audit log records the `429`.

### Formation resource

A `quota` formation resource (`QuotaResourceProperties`) takes `scope`, `scope_ref`, `metric`, `unit`, `per_key`, `window`, `limit`, `mode`, `on_unpriced`, `meter_type`, validated by the same function as the REST route. `scope_ref` may be a `{ "ref": … }` to an actor or actor group resource in the same template. Only `limit` and `mode` update through the lifecycle. Unknown fields are `400`.

`scope`, `scope_ref`, `metric`, `unit`, `per_key`, `window`, and `meter_type` are immutable (they key the window counters). Declaring a **different** value fails the operation: the formation is left `status: "failed"` with the field named in the operation error, and the quota keeps every previous value (`limit` and `mode` are never applied piecemeal). Restating a current value is fine; `scope`, `metric`, and `window` are required on create, so templates carry them on every update. To change one, replace the resource.

Omitting the nullable `scope_ref` means "not supplied", not clearing it; an explicit `null` disagreeing with the stored ref is a change. For `actor` scope, `null` is [one budget per actor](#scope_ref-null-means-one-budget-per-actor), a ref one named actor; for `actor_group`, the same per group.

### Self-modification footgun

Quota mutations are ordinary IAM actions. Do **not** grant `quotas:UpdateQuota` / `quotas:DeleteQuota` to an autonomous API-key principal whose spend the quota caps. An admin JWT (never blocked by request quotas) can always raise or remove a quota.

### Who may act on a quota

Every route that acts on one quota is authorized against **that quota's** SRN,
`srn:project/<project_id>/quota/<quota_id>`, not against the project. A policy may therefore name the quotas it
covers:

```json
{
  "statement": [
    {
      "effect": "Allow",
      "action": ["quotas:GetQuota", "quotas:UpdateQuota"],
      "resource": ["srn:project/proj_V1StGXR8Z5jdHi6B/quota/quota_V1StGXR8Z5jdHi6B"]
    }
  ]
}
```

Refusals keep the shapes [IAM](./iam.md#what-a-denial-looks-like) defines: a read the caller may not perform, and sees through no other read it holds, is `404` (a quota it may not see does not announce itself), a write is `403`. A resource outside a scoped credential's project is `404` to it on every route, and `403 API_KEY_PROJECT_SCOPE` only answers a request that names another project. A write on a resource in a project none of the caller's policies name is `404` too — the same answer their read would get, so a refusal never confirms existence across a tenant boundary.

Listing quotas stays project-scoped: [`GET /api/v1/quotas`](/docs/api/quotas/list-quotas) asks whether the caller may list quotas in a project at all, so a policy that names individual quotas grants no listing.

## Examples

### Create a quota

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine create-quota --project-id proj_ABC --scope api_key --scope-ref key_ABC \
  --metric requests --window rolling_1m --limit 600
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
import { NaturaliEngineClient } from '@naturali/engine-sdk';
const naturaliEngine = new NaturaliEngineClient({ baseUrl: 'https://api.example.com', token: 'sk_...' });

const { data, error } = await naturaliEngine.quotas.createQuota({
  body: {
    project_id: 'proj_ABC',
    scope: 'api_key',
    scope_ref: 'key_ABC',
    metric: 'requests',
    window: 'rolling_1m',
    limit: 600,
  },
});
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST https://api.example.com/api/v1/quotas \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{"project_id":"proj_ABC","scope":"api_key","scope_ref":"key_ABC","metric":"requests","window":"rolling_1m","limit":600}'
```

</TabItem>
</Tabs>

### Cap the stored corpus

In `monitor` mode first: it reports which projects would breach and refuses nothing.

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine create-quota --project-id proj_ABC --scope project \
  --metric storage_bytes --window current --limit 5000000000 --mode monitor
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
import { NaturaliEngineClient } from '@naturali/engine-sdk';
const naturaliEngine = new NaturaliEngineClient({ baseUrl: 'https://api.example.com', token: 'sk_...' });

const { data, error } = await naturaliEngine.quotas.createQuota({
  body: {
    project_id: 'proj_ABC',
    scope: 'project',
    metric: 'storage_bytes',
    window: 'current',
    limit: 5_000_000_000,
    mode: 'monitor',
  },
});
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST https://api.example.com/api/v1/quotas \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{"project_id":"proj_ABC","scope":"project","metric":"storage_bytes","window":"current","limit":5000000000,"mode":"monitor"}'
```

</TabItem>
</Tabs>

### Cap the cases of each clinic

One quota gives every [actor group](./actor-groups.md) 30 cases a month. The app reports each case [before its work starts](#unit-enforcement).

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine create-quota --project-id proj_ABC --scope actor_group \
  --metric units --unit case --window calendar_month --limit 30

naturali-engine report-quota-units --project-id proj_ABC --unit case \
  --actor-group-id agrp_ABC --idempotency-key case-8421

naturali-engine get-quota-units --project-id proj_ABC --unit case --actor-group-id agrp_ABC
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
import { NaturaliEngineClient } from '@naturali/engine-sdk';
const naturaliEngine = new NaturaliEngineClient({ baseUrl: 'https://api.example.com', token: 'sk_...' });

await naturaliEngine.quotas.createQuota({
  body: {
    project_id: 'proj_ABC',
    scope: 'actor_group',
    metric: 'units',
    unit: 'case',
    window: 'calendar_month',
    limit: 30,
  },
});

const { error } = await naturaliEngine.quotas.reportQuotaUnits({
  body: {
    project_id: 'proj_ABC',
    unit: 'case',
    actor_group_id: 'agrp_ABC',
    idempotency_key: 'case-8421',
  },
});
if (error) throw new Error(JSON.stringify(error)); // do not start the case

const { data } = await naturaliEngine.quotas.getQuotaUnits({
  query: { project_id: 'proj_ABC', unit: 'case', actor_group_id: 'agrp_ABC' },
});
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST https://api.example.com/api/v1/quotas \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{"project_id":"proj_ABC","scope":"actor_group","metric":"units","unit":"case","window":"calendar_month","limit":30}'

curl -X POST https://api.example.com/api/v1/quotas/units \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{"project_id":"proj_ABC","unit":"case","actor_group_id":"agrp_ABC","idempotency_key":"case-8421"}'

curl "https://api.example.com/api/v1/quotas/units?project_id=proj_ABC&unit=case&actor_group_id=agrp_ABC" \
  -H "Authorization: Bearer <token>"
```

</TabItem>
</Tabs>

### Cap the portfolios each customer holds

Every actor holds at most 5 portfolios. The app [reports, releases and recounts](#units-held-now) them by their own ids.

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine create-quota --project-id proj_ABC --scope actor \
  --metric units --unit portfolio --window current --limit 5

naturali-engine set-quota-unit-holdings --project-id proj_ABC --unit portfolio \
  --actor-id actor_ABC --idempotency-keys '["portfolio-1","portfolio-2"]'

naturali-engine report-quota-units --project-id proj_ABC --unit portfolio \
  --actor-id actor_ABC --idempotency-key portfolio-3

naturali-engine release-quota-units --project-id proj_ABC --idempotency-key portfolio-1
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
import { NaturaliEngineClient } from '@naturali/engine-sdk';
const naturaliEngine = new NaturaliEngineClient({ baseUrl: 'https://api.example.com', token: 'sk_...' });
const portfolios = { project_id: 'proj_ABC', unit: 'portfolio', actor_id: 'actor_ABC' };

await naturaliEngine.quotas.createQuota({
  body: {
    project_id: 'proj_ABC',
    scope: 'actor',
    metric: 'units',
    unit: 'portfolio',
    window: 'current',
    limit: 5,
  },
});

// What the customer already holds.
await naturaliEngine.quotas.setQuotaUnitHoldings({
  body: { ...portfolios, idempotency_keys: ['portfolio-1', 'portfolio-2'] },
});

const { error } = await naturaliEngine.quotas.reportQuotaUnits({
  body: { ...portfolios, idempotency_key: 'portfolio-3' },
});
if (error) throw new Error(JSON.stringify(error)); // do not create it

await naturaliEngine.quotas.releaseQuotaUnits({
  body: { project_id: 'proj_ABC', idempotency_key: 'portfolio-1' },
});
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST https://api.example.com/api/v1/quotas \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{"project_id":"proj_ABC","scope":"actor","metric":"units","unit":"portfolio","window":"current","limit":5}'

curl -X PUT https://api.example.com/api/v1/quotas/units/holdings \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{"project_id":"proj_ABC","unit":"portfolio","actor_id":"actor_ABC","idempotency_keys":["portfolio-1","portfolio-2"]}'

curl -X POST https://api.example.com/api/v1/quotas/units \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{"project_id":"proj_ABC","unit":"portfolio","actor_id":"actor_ABC","idempotency_key":"portfolio-3"}'

curl -X POST https://api.example.com/api/v1/quotas/units/release \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{"project_id":"proj_ABC","idempotency_key":"portfolio-1"}'
```

</TabItem>
</Tabs>

### Cap the wallets of each portfolio

Every portfolio takes at most 100 wallets. The app names the portfolio in [`key`](#units-of-each-key), and releases them all when it is deleted.

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine create-quota --project-id proj_ABC --scope actor \
  --metric units --unit wallet --per-key true --window current --limit 100

naturali-engine set-quota-unit-holdings --project-id proj_ABC --unit wallet \
  --actor-id actor_ABC \
  --keys '[{"key":"port_123","idempotency_keys":["wallet-1","wallet-2"]}]'

naturali-engine report-quota-units --project-id proj_ABC --unit wallet \
  --key port_123 --actor-id actor_ABC --idempotency-key wallet-3

naturali-engine release-quota-units --project-id proj_ABC --unit wallet \
  --key port_123
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
import { NaturaliEngineClient } from '@naturali/engine-sdk';
const naturaliEngine = new NaturaliEngineClient({ baseUrl: 'https://api.example.com', token: 'sk_...' });

await naturaliEngine.quotas.createQuota({
  body: {
    project_id: 'proj_ABC',
    scope: 'actor',
    metric: 'units',
    unit: 'wallet',
    per_key: true,
    window: 'current',
    limit: 100,
  },
});

const wallets = { project_id: 'proj_ABC', unit: 'wallet' };

await naturaliEngine.quotas.setQuotaUnitHoldings({
  body: {
    ...wallets,
    actor_id: 'actor_ABC',
    keys: [{ key: 'port_123', idempotency_keys: ['wallet-1', 'wallet-2'] }],
  },
});

const { error } = await naturaliEngine.quotas.reportQuotaUnits({
  body: {
    ...wallets,
    key: 'port_123',
    actor_id: 'actor_ABC',
    idempotency_key: 'wallet-3',
  },
});
if (error) throw new Error(JSON.stringify(error));

await naturaliEngine.quotas.releaseQuotaUnits({
  body: { ...wallets, key: 'port_123' },
});
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST https://api.example.com/api/v1/quotas \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{"project_id":"proj_ABC","scope":"actor","metric":"units","unit":"wallet","per_key":true,"window":"current","limit":100}'

curl -X PUT https://api.example.com/api/v1/quotas/units/holdings \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{"project_id":"proj_ABC","unit":"wallet","actor_id":"actor_ABC","keys":[{"key":"port_123","idempotency_keys":["wallet-1","wallet-2"]}]}'

curl -X POST https://api.example.com/api/v1/quotas/units \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{"project_id":"proj_ABC","unit":"wallet","key":"port_123","actor_id":"actor_ABC","idempotency_key":"wallet-3"}'

curl -X POST https://api.example.com/api/v1/quotas/units/release \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{"project_id":"proj_ABC","unit":"wallet","key":"port_123"}'
```

</TabItem>
</Tabs>

### List one organization's quotas

[`GET /api/v1/quotas`](/docs/api/quotas/list-quotas) takes `scope` and `scope_ref`: only the quotas matching both are listed, and a cursor is bound to them. An unknown `scope`, or `scope_ref` repeated, is `400 VALIDATION_FAILED`.

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine list-quotas --scope organization --scope-ref org_ABC
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data, error } = await naturaliEngine.quotas.listQuotas({
  query: { scope: 'organization', scope_ref: 'org_ABC' },
});
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl "https://api.example.com/api/v1/quotas?scope=organization&scope_ref=org_ABC" \
  -H "Authorization: Bearer <token>"
```

</TabItem>
</Tabs>

### Get a quota with current usage

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine get-quota --quota-id quota_ABC
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data, error } = await naturaliEngine.quotas.getQuota({
  path: { quota_id: 'quota_ABC' },
});
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl https://api.example.com/api/v1/quotas/quota_ABC \
  -H "Authorization: Bearer <token>"
```

</TabItem>
</Tabs>
