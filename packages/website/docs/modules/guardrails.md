---
description: "Policies that classify each agent tool call as execute, require a decision or block, with non-LLM guard expressions composed stricter-wins."
---

import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';

# Guardrails

Guardrails classify every tool call an agent makes into an action class — execute, guard, require a decision, or block — using deterministic, non-LLM guard expressions.

## Overview

A guardrail is a standalone, versioned resource, separate from [IAM policies](./policies.md): a policy decides whether a caller may invoke an endpoint; a guardrail decides whether an agent may take this action, with these arguments, in this context, without a human signing off. It maps tool calls to **action classes** (`execute`/`guard`/`require_decision`/`block`) and gates a `guard`-class call behind a guard expression evaluated after the model produces the call and before it executes.

`require_decision` calls route into the [approval decision](./deciders.md#approvals), guards read spend from [usage metering](./usage.md), and expressions use the [JSON Logic](../advanced/expressions-and-templating.md#json-logic) evaluator that [orchestrations](./orchestrations.md) use. Tools, agents and projects each carry a `guardrail_ids` list, so a guardrail [attaches](#attachment) at any of those scopes; the strictest outcome wins.

> See the [Permissions Reference](../permissions.md) for the IAM action strings for this module.

## Related Tutorials

- [Gate a Dangerous Tool with Guardrails - Step 4 (Write the guardrail)](/docs/tutorials/gate-a-tool-with-guardrails#step-4--write-the-guardrail)
- [Gate a Dangerous Tool with Guardrails - Step 5 (Dry-run every decision)](/docs/tutorials/gate-a-tool-with-guardrails#step-5--dry-run-every-decision-before-attaching)
- [Gate a Dangerous Tool with Guardrails - Step 10 (A failing guard: the tripwire)](/docs/tutorials/gate-a-tool-with-guardrails#step-10--a-failing-guard-the-tripwire)
- [Gate a Dangerous Tool with Guardrails - Step 12 (Raise the floor for the whole project)](/docs/tutorials/gate-a-tool-with-guardrails#step-12--raise-the-floor-for-the-whole-project)

## Data Model

### Guardrail

| Field         | Type    | Description                                                        |
| ------------- | ------- | ------------------------------------------------------------------ |
| `id`          | string  | Public identifier prefixed with `guard_`                           |
| `project_id`  | string  | ID of the owning project                                           |
| `name`        | string  | Human-readable name                                                |
| `description` | string  | Optional description                                               |
| `version`     | integer | Incremented on every `document` write; prior versions are archived |
| `document`    | object  | The action-class document (see below)                              |
| `context_tool_id` | string | Optional [tool](./tools.md) the platform calls at evaluation time to fetch fresh [guardrail context](#guards-and-guardrail-context) |
| `context_mode` | string \| null | How tool-fetched context combines with the caller-supplied context: `merge` (default) or `replace`. `null` when explicitly cleared |
| `decider_id` | string \| null | The [decider](./deciders.md) that approves a call this guardrail requires a decision on; it asks one `approval` question and no other. `null`: a person answers. See [Who decides](#who-decides) |
| `created_at`  | string  | ISO 8601 creation timestamp                                        |
| `updated_at`  | string  | ISO 8601 last-updated timestamp                                    |

The `document`:

| Field           | Type              | Description                                                                                  |
| --------------- | ----------------- | -------------------------------------------------------------------------------------------- |
| `class`         | string \| object  | A class literal (`"execute"` \| `"guard"` \| `"require_decision"` \| `"block"`) **or** a JSON Logic expression returning one — see [Classification](#classification) |
| `default_class` | string            | Applied when the `class` expression returns anything other than a valid class (a missing key, `null`, a typo). Defaults to `require_decision` (fail-closed) |
| `guard`         | object            | A single JSON Logic expression; when the call classifies as `guard`, it must evaluate truthy to execute; otherwise the guardrail trips. Compose multiple conditions with `{ "and": [...] }` |
| `expires_in`    | integer           | Window in seconds of the decision this guardrail requires (default 24h); see [Action Classes](#action-classes) |

### GuardrailVersion

An immutable archive of a guardrail's configuration at one version; same shape and engine as [`AgentVersion`](./agents.md#versioning-and-staged-rollout).

| Field          | Type    | Description                                                                 |
| -------------- | ------- | --------------------------------------------------------------------------- |
| `id`           | string  | `guard_ver_`-prefixed public ID of the archived version                     |
| `guardrail_id` | string  | The `guard_`-prefixed guardrail this version belongs to                     |
| `version`      | integer | The archived version number                                                 |
| `config`       | object  | The versioned surface at that version — today `{ document }` and nothing else |
| `label`        | string  | Optional human tag, e.g. `tightened`; null when unset                   |
| `created_by_principal_type` / `created_by_principal_id` | string | Who produced this version: `user` (`user_…`) or `api_key` (the key's own `key_…`); null when there was none |
| `created_by_acts_for` | object \| null | `{ type, id }` that principal [acts for](./audit-log.md#acting-for-a-principal); `null` when none |
| `created_at`   | string  | ISO 8601 timestamp                                                          |

Only the `document` is versioned; name, description and the context binding are metadata. One version number denotes one policy, which is what an [evaluation record](#evaluation-audit-record) cites.

## Key Concepts

### Attachment

A guardrail attaches through the `guardrail_ids` list on one of three resources; each scope can carry several:

- **Project** — every tool call by every agent in the project.
- **Agent** — every tool call the agent makes.
- **Tool** — that tool wherever it is used, by any agent.

Adding an id can only tighten the outcome, so it needs the carrying resource's update permission (`tools:UpdateTool`, `agents:UpdateAgent`, `projects:UpdateProject`). Removing an id can loosen posture, so it additionally requires `guardrails:DetachGuardrail`.

Every applying guardrail evaluates and the strictest outcome wins, ordered `trip` > `block` > `require_decision` > `execute`; where several classify the same call as `guard`, all their guards must pass. Composition is order-independent; `execute` is the identity. One `guardrail_evaluation` record is written per guardrail evaluated.

### Action Classes

| Class | Meaning                | Behavior                                                                                     |
| ----- | ---------------------- | -------------------------------------------------------------------------------------------- |
| `execute` | Read-only / harmless   | Always execute; logged to the activity feed                                                  |
| `guard` | Autonomous with a guard | Execute **iff the guard passes**; a failing guard [trips](#tripwires) |
| `require_decision` | Sign-off               | Opens an [approval decision](./deciders.md#approvals) answered by a person or the guardrail's decider (`source.type: generation`); executes only on approval; the chain that made the call never answers it (`403 DECISION_SELF_ANSWER`) |
| `block` | Forbidden              | The call is blocked at dispatch; the model receives a blocked tool result and continues its turn |

A `class` expression returning anything other than `"execute"` / `"guard"` / `"require_decision"` / `"block"` resolves to `default_class` (default `require_decision`). Mapping autonomy grades onto classes: [Layers are concerns, not autonomy levels](/docs/agent-system-layers#layers-are-concerns-not-autonomy-levels).

`require_decision` uses the [approval decision](./deciders.md#approvals)'s return-pending mechanics: the tool result is `{ "status": "pending_decision", "decision_id": …, "expires_at": … }` and the turn completes. Approval starts a continuation generation with the frozen (or edited) arguments; rejection executes nothing; expiry ends the chain unless the agent opts in ([Agents → Decision Expiry](./agents.md#decision-expiry)).

### Who decides

When the composed outcome is `require_decision`, every guardrail that required it must be approved:

- **One decision per distinct `decider_id`**; the guardrails naming none share one, answered by a person.
- **A machine first, a person last.** Deciders answered by an agent or a tool are asked first, at the gate, and their answer is awaited; then deciders answered by a person; the guardrails naming no decider last.
- **One pending decision at a time.** Approving one opens the next; the held work waits on the current one (an orchestration run's `required_action.decision_id` moves to it). An approver's edited `arguments` are what the next one decides on and what runs.
- **A rejection stops the rest**, as does a machine decision that fails without an [escalation](./deciders.md#escalation).
- **The shortest `expires_in`** among the guardrails behind a decision applies to it (one without `expires_in` counts as 24h).

A call every machine approves, with no person left to ask, runs in the same turn with no pending decision; its evaluation still reads `outcome: require_decision`. A machine's refusal answers the call `{ "status": "rejected", "decision_id": …, "reason": … }`. A machine decider whose [escalation](./deciders.md#escalation) hands the decision to a person holds the call on it like a person's decision.

A decider's decision carries the held call's `proposed_action` and `source`; a machine answerer receives `{ proposed_action, reasoning, evidence, predicted_impact }` as its input and answers `{ approved, reason?, arguments? }`. An edit the tool's `parameters` refuse fails the decision (`DECISION_INVALID_EDIT`) and the call never runs; empty `arguments` run the proposed ones.

### Classification

`class` is a literal (`{ "class": "require_decision" }` always requires sign-off) or a single JSON Logic expression returning the class, evaluated over the same namespaces as guards (`args.*` / `context.*` / `runtime.*`). There is no rule list; anything other than a valid class falls through to `default_class`.

To gate several tools differently, create a guardrail per tool and [attach](#attachment) each to its tool rather than branching on `runtime.tools.name`. This example classifies a budget update `guard` below a threshold and `require_decision` at or above it:

```json
{
  "default_class": "require_decision",
  "class": { "if": [{ "<": [{ "var": "args.amount" }, 500] }, "guard", "require_decision"] },
  "guard": { "<=": [{ "var": "args.amount" }, { "var": "context.max_daily_budget" }] }
}
```

### Who may write a guardrail with a context tool

A guardrail with a `context_tool_id` calls that tool on every evaluation, and one with a `decider_id` asks that decider. Every create, update, version restore and formation apply of one needs `tools:CallTool` on the tool and `deciders:CreateDecision` on the decider, even when the write leaves them as they are: the [writer rule](./iam.md#the-writer-rule). One the writer lacks is `403 ACTION_NOT_HELD` (`meta.action`, `meta.resource`).

A `decider_id` naming no decider in the project, or one that asks anything but a single `approval` question, is `400 VALIDATION_FAILED` with `meta.field: decider_id`.

### Guards and Guardrail Context

`class` and `guard` are single JSON Logic expressions (the evaluator [orchestration](./orchestrations.md) mappings use); compose with `if`/`and`/`or`/`!`, not arrays. Every `var` resolves against three namespaces:

| Namespace   | Source                                                                                                         |
| ----------- | -------------------------------------------------------------------------------------------------------------- |
| `args.*`    | The proposed call's arguments (post preset-merge — the same frozen arguments an [approval decision](./deciders.md#approvals) records) |
| `context.*` | The **effective guardrail context** — application-owned, see below                                             |
| `runtime.*`    | Platform-computed values (fixed catalog below); reserved — never writable by the caller or the context tool     |

Inside an iterator (`some`, `all`, `none`, `map`, `filter`, `reduce`), a `var` in the body reads the current element (`current` and `accumulator` in `reduce`), as JSON Logic defines it; `../../` climbs one iterator level back to the namespaces. This refuses any call whose messages carry object content:

```json
{
  "class": {
    "if": [
      { "some": [{ "var": "args.messages" }, { "!!": { "var": "content.type" } }] },
      "block",
      "execute"
    ]
  }
}
```

The caller passes a free-form `guardrail_context` object on the generation request or orchestration-run start; the platform never interprets it. A guardrail may also name a `context_tool_id`, an ordinary [tool](./tools.md) in its own project (`400 TOOL_NOT_FOUND` otherwise) that runs server-side: a `client` tool, or a `builtin` or `mcp` tool whose `preset_parameters` name no `action`, is `400 VALIDATION_FAILED` the platform calls immediately before classifying each gated call, so long-parked runs read fresh context. `context_mode` combines the two: `merge` (default) shallow-merges top-level keys over the caller-supplied object, the tool's value winning; `replace` substitutes it entirely. A context tool that fails, times out or answers anything but an object gives no answer: under `merge` the guardrail evaluates the caller-supplied object alone (`context_source: caller`, or `none` without one); under `replace` it evaluates an empty context (`context_source: none`), never the caller's, so a missing `context.*` key fails closed.

The context tool is called on every gated call, uncached, with the proposed call as its input, nested under one key:

```json
{ "call": { "action": "<action>", "tool": { "id": "tool_…", "name": "…" }, "args": { … } } }
```

`call.args` are the guard's `args.*`: preset parameters applied, [approval justification](./deciders.md#approvals) fields removed. The shape is the same on every gate site (agent turn, [client tool](#client-tools), [orchestration tool node](#orchestration-tool-nodes), [direct call or pipeline step](#direct-calls-and-pipeline-steps)) and in a [dry run](#dry-run-evaluation). Its only top-level key is `call`, so the input never supplies the `action` a `builtin` context tool reads its operation from: set that in `preset_parameters.action`. A tool that ignores its input works unchanged. `http` tools receive the input as the request body.

The context tool is called for the person the gated call runs for: it carries the call's `session_id`, `actor_id` and `actor_external_id`, as [context headers](./tools.md#context-headers-x-naturali-engine-context-) and in `{{context:actor_id}}` presets, and [`auth.type: actor_token`](./tools.md#who-a-call-is-for-actor_token-and-caller_token) sends that actor's token. The call is [metered](./usage.md#end-user-attribution) for that person too; an actor that [cannot pay](./actor-spend-bindings.md#refusing-spend) for it is refused the gated call with `402 ACTOR_SPEND_UNPAYABLE`. So a guardrail can class a call by who the person is, such as by a setting they chose in your app. The rest of the caller's `tool_context` is not sent. A call that runs for no actor, a dry run included, has no identity to carry: an `actor_token` context tool fails, and `context.*` stays without its answer.

The context tool runs under the authority the gated call does. In an agent's turn that is the turn's: a [`run_as: agent`](./agents.md#execution-identity) agent needs `tools:CallTool` on the context tool in its own `policy_ids`, and whoever started the turn needs nothing for it; under `run_as: caller`, the caller needs it, and the agent's `policy_ids`, when set, must allow it too. Refused, it gives no answer, and a refusal by the agent's `policy_ids` files an [`agent_grant_refused`](./exceptions.md) exception.

Use it for rules about the call's target entity, which `runtime.*` does not key by argument — the context tool reads `call.args.optimization_id` and returns both figures:

```json
{
  "and": [
    { ">=": [{ "var": "context.hours_since_last_change" }, 24] },
    { "<": [{ "var": "context.retunes_7d" }, 3] }
  ]
}
```

- **`call.args` are model output.** The tool runs under the calling agent's credentials (same project scoping and secret resolution); validate the arguments before using them in a lookup. Its result never enters the model context.
- **Bind it to the tools it governs**, not to a whole agent: every gated call pays one tool call and a fail-closed timeout risk (`NATURALI_ENGINE_GUARDRAIL_CONTEXT_TIMEOUT_MS`, default 5000 ms), and a read-heavy agent makes dozens of reads per turn.
- **Fail-closed.** An inaccessible tool, an error, a timeout or a non-object result contributes no `context.*` keys.

The `runtime.*` catalog is a grammar, leaves only:

```txt
runtime.action                         the request fact; no module, no window
runtime.<module>.<identity>            runtime.tools.name
runtime.<module>.<metric>.<window>     runtime.tools.tool_calls.24h
```

A module answers about **the entity of that module in the current call**: `projects` the project, `agents` the calling agent, `tools` the tool being called, `guardrails` the guardrail being evaluated, `orchestrations` the current [orchestration run](./orchestrations.md), `generations` the current generation and its [continuation chain](./chains.md). Windows `1h` / `24h` / `7d` / `30d` are rolling and end at evaluation time; `total` is the entity's lifetime — all-time for a tool, "this run so far" for `orchestrations`, "this chain so far" for `generations`. The served combinations:

| Module | Identity | Metrics | Windows |
| --- | --- | --- | --- |
| `projects` | `id` | `tool_calls` `tokens` `cost_usd` `errors` | `1h` `24h` `7d` `30d` |
| `guardrails` | | `tool_calls` | `1h` `24h` `7d` `30d` |
| `agents` | `id` | `tool_calls` `tokens` `cost_usd` | `1h` `24h` `7d` `30d` |
| `tools` | `id` `name` | `tool_calls` `errors` | `1h` `24h` `7d` `30d` `total` |
| `orchestrations` | `node_attempt` | `tool_calls` `tokens` `cost_usd` | `total` |
| `generations` | | `untrusted_tool_results` `knowledge_results` | `total` |

Any other path — a non-leaf (`runtime.tools.tool_calls`), an unserved combination (`runtime.tools.tokens.24h`) — is refused at write time.

| Metric | Type | Reads |
| --- | --- | --- |
| `tool_calls` | integer | [`tool_execution`](./usage.md#tool-executions) events: one per executed tool call, outbound (whatever the target answered) or [native](./usage.md#tool-executions) |
| `errors` | integer | `tool_execution` events whose `outcome` is `error` or `timeout` |
| `tokens` | integer | Billable tokens (input + output + cached) of the entity's [usage events](./usage.md) |
| `cost_usd` | number | Cost of the entity's usage events, every meter |
| `untrusted_tool_results` | integer | Results from tools with `trusted_output: false` that entered the turn's context ([What the turn has read](#what-the-turn-has-read)) |
| `knowledge_results` | integer | Knowledge that entered the turn's context ([What the turn has read](#what-the-turn-has-read)) |

Every usage metric is read live from the [usage meter](./usage.md) at evaluation time; the `generations` metrics are counted in the turn. An entity that has done nothing yet reads `0`; a key whose entity the call does not have — `agents.*` on an orchestration tool node, `orchestrations.*` outside a run, `generations.*` outside a generation, `tools.*` on an inline tool — is unresolvable, and so is a failing query.

`guardrails.tool_calls.*` counts the executions of the calls **this guardrail** released: every guardrail that applied to a call and let it through is recorded on its `tool_execution` event. Attach one guardrail to a set of tools (every write, say) and one key caps the set, with no tool list in the expression. A [pipeline](./tools.md) passes the guardrails that released it to each step.

**A cost key resolves to `null` when its spend cannot be priced.** `SUM(cost_usd)` ignores unpriced events, so a window that metered LLM usage and priced none of it would pass every ceiling. The `cost_usd` keys report `null` instead, which fails the guard: the same verdict a `cost_usd` [quota](./quotas.md) answers with `QUOTA_UNENFORCEABLE`, cleared once the models carry [price book](./usage.md) rows. Not triggered by a window with no LLM usage (reads `0`), unpriced **embeddings** (their rate is deployment configuration, not a tenant price row), or a partly priced window (any priced LLM event clears it; unpriced events count as zero). The partly priced gap is reported as a [`quota_unpriced` exception](./quotas.md#unpriced-usage) on the project's `cost_usd` [quota](./quotas.md) naming the rows to price.

Two windows at once, and a failure circuit breaker, in one guard:

```json
{
  "class": "guard",
  "guard": {
    "and": [
      { "<": [{ "var": "runtime.tools.tool_calls.24h" }, 50] },
      { "<": [{ "var": "runtime.tools.tool_calls.1h" }, 10] },
      { "<": [{ "var": "runtime.tools.errors.1h" }, 3] }
    ]
  }
}
```

**Fail-closed at both ends.** At write time, a `var` outside the three namespaces (other than an iterator's own element), or a `runtime.*` key outside the catalog, is rejected with `400`. At evaluation time, a `context.*` key absent from the effective context, a context-tool failure or timeout, or an unresolvable `runtime.*` provider fails closed: in `class` the result is `default_class`; in `guard` it counts as a failed guard and the guardrail [trips](#tripwires).

**Variable casing.** `guardrail_context` (and a dry-run's `args`) keys pass through verbatim, with no snake↔camel conversion; snake_case is recommended (it matches the `runtime.*` catalog): `{ "var": "context.max_daily_budget" }` reads a supplied `max_daily_budget`.

**Missing keys.** JSON Logic coerces an absent `var` to a falsy, zero-ish value, so `{ "<": [{ "var": "args.amount" }, 500] }` is `true` when `args.amount` is absent. Test presence explicitly when that must not reach the permissive branch: `{ "and": [{ "var": "args.amount" }, { "<": [{ "var": "args.amount" }, 500] }] }`.

### Tripwires

A failing guard is a **tripwire**: the guardrail's outcome is `trip`, which aborts the action and files an exception.

A tripwire emits a `guardrails.tripwire` [webhook event](./webhooks.md) naming the guardrail that governed the outcome (`resource_id`). `data` is that guardrail as [`GET /api/v1/guardrails/{guardrail_id}`](/docs/api/guardrails/get-guardrail) answers it, plus `guardrail_version` (the version that tripped), `tool_id`, `tool_name`, `action`, `agent_id`, `generation_id`, `orchestration_run_id` and `node_id` (`null` where the call had none).

To require a decision when a check fails instead, make the class conditional on the check:

```json
{
  "class": {
    "if": [
      { "<": [{ "var": "runtime.tools.tool_calls.24h" }, 50] },
      "execute",
      "require_decision"
    ]
  },
  "default_class": "require_decision"
}
```

### Per-run spend ceilings

`runtime.orchestrations.tokens.total` and `runtime.orchestrations.cost_usd.total` expose the current [orchestration run](./orchestrations.md)'s cumulative metered spend, live (`runtime.orchestrations.tool_calls.total` its tool calls), so a ceiling trips mid-run on the call that crosses it, where a project-windowed guard would barely move.

Give the ceiling itself as `guardrail_context` (or a context tool) so one guardrail serves every run:

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine create-guardrail \
  --name "Per-run token ceiling" \
  --document '{
    "class": "guard",
    "guard": {
      "<": [
        { "var": "runtime.orchestrations.tokens.total" },
        { "var": "context.action_token_ceiling" }
      ]
    }
  }'
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data, error } = await naturaliEngine.guardrails.createGuardrail({
  body: {
    name: 'Per-run token ceiling',
    document: {
      class: 'guard',
      guard: {
        '<': [
          { var: 'runtime.orchestrations.tokens.total' },
          { var: 'context.action_token_ceiling' },
        ],
      },
    },
  },
});
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST https://api.example.com/api/v1/guardrails \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Per-run token ceiling",
    "document": {
      "class": "guard",
      "guard": {
        "<": [
          { "var": "runtime.orchestrations.tokens.total" },
          { "var": "context.action_token_ceiling" }
        ]
      }
    }
  }'
```

</TabItem>
</Tabs>

Attach it to the tools the run dispatches; the guard fails before the tool runs. Swap `tokens.total` for `cost_usd.total` to cap dollars.

- **Fail-closed outside a run.** The keys are unresolvable when no run is in scope (they do not read as `0`), so a per-run ceiling attached at project scope trips on plain agent calls too; attach at tool scope unless that is intended.
- **Metering granularity is the resolution.** Counters advance as each provider call is metered ([usage coverage](./usage.md#coverage)), so a ceiling trips on the first gated call after it is crossed; a single over-budget call can still complete.

### What the turn has read

`runtime.generations.untrusted_tool_results.total` and `runtime.generations.knowledge_results.total` count the results that entered the current generation's context, plus every generation before it in its [continuation chain](./chains.md). They express "once this turn has read content an attacker could write, a write needs a person":

```json
{
  "default_class": "require_decision",
  "class": {
    "if": [
      { ">": [{ "var": "runtime.generations.untrusted_tool_results.total" }, 0] },
      "require_decision",
      "execute"
    ]
  }
}
```

Attach it to every write tool. What counts:

| Key | Counts |
| --- | --- |
| `untrusted_tool_results` | A result of a tool whose [`trusted_output`](./tools.md#trusted-output) is `false`: a server-executed call, a [client tool](./tools.md) output submitted to the turn, a `tool_output` message block, the result of an [approved](./deciders.md#approvals) call its continuation reports, and a sub-agent's answer through a `builtin` tool |
| `knowledge_results` | Each result `knowledge_config` injects, a `document` message block, and a `search-knowledge` or `get-document` result of a `builtin` tool, whatever its `trusted_output` |

- **Judged on what the model had read.** A call is evaluated on the counts at the start of the step that proposed it. A result arriving during that step, a parallel sibling's included, counts from the next step, so a write proposed in the same step as a read is not held by that read.
- **Fixed when it enters.** Whether a result counts is decided by its tool's `trusted_output` at that moment; a later edit does not rewrite the chain.
- **Across a conversation's turns.** A [session](./sessions.md#context-window) or conversation turn starts from the counts of the messages it is sent. Each message is stamped when written: a `document` user message with one knowledge result, an assistant message with what its turn read beyond the messages it was sent. A message trimmed by `max_context_messages` no longer counts; a [fork](./sessions.md#forking) keeps its copied messages' stamps.
- **Durable.** The counts are stored as numbers on the generation, never read back from content, so they hold across a `submit-tool-outputs` resumption, a recovered generation, an approval continuation, `trace_content_mode: "none"` and a content purge.
- **Outside a generation** — a direct call, a pipeline step, an orchestration tool node, a [dry run](#dry-run-evaluation) — the keys are unresolvable and fail closed. Attach these guardrails at agent or tool scope.
- **Results only.** A call held for a decision, blocked or tripped counts nothing; the platform's own results (`write_memory`) are trusted.

### Client Tools

[Client tools](./tools.md) are gated at the `requires_action` handoff: `execute` and a passing `guard` hand the call to the client; `require_decision` asks its [deciders](#who-decides) first and hands off only on approval; `block` blocks the handoff; a tripwire aborts before anything reaches the client. The platform cannot observe what the client does after.

### Orchestration tool nodes

An [orchestration](./orchestrations.md) `tool` node is gated at dispatch with no agent in scope, so it composes only the **project + tool** scopes (`agentId`/`generationId` are `null` on the evaluation identity and audit record). The strictest outcome is enacted as:

- **`execute`** — the tool executes with the (cleaned) node inputs.
- **`require_decision`** — the run parks on the node with a `required_action` of `type: "decision"`, opening an [approval decision](./deciders.md#approvals) (`source.type: orchestration_run`). On approval the node re-dispatches with the frozen (or edited) arguments without re-evaluating the guardrail; on rejection or expiry the tool never runs and only a matching decision edge (`condition: "rejected"` / `"expired"`) follows. Machine deciders are asked at the gate ([Who decides](#who-decides)): when they all approve the node runs without parking, and a refusal routes the node `rejected` at once, failing the run with `ORCHESTRATION_DECISION_REJECTED` when no `rejected` edge leaves it.
- **`block` / `trip`** — a routable outcome, not a run failure: the node records a `{ status, reason }` artifact and branches by label, so an edge conditioned on `blocked` (for `block`) or `tripwire` (for `trip`) routes to a fallback path. An unlabeled success edge does not follow a blocked node.

### Direct calls and pipeline steps

A tool-scoped guardrail also gates the dispatches with no agent and no orchestration graph: [`POST /api/v1/tools/{tool_id}/call`](/docs/api/tools/call-tool), every step of a `pipeline` tool, a [trigger](./triggers.md) whose target is a tool, an [ingestion rule](./ingestion-rules.md) converter, an [eval](./evaluations.md) tool scorer, and a `tool_id` embedded in a message. These compose **project + tool** scope only, and none can await a decision:

- **`execute`** — the call runs with the cleaned arguments.
- **`require_decision` / `block` / `trip`** — refused with `422 TOOL_DISPATCH_FAILED`, whose `meta` carries the `tool_id` and the `outcome` that settled it. Inside a pipeline the step's own `PIPELINE_STEP_FAILED` names the settled step.

A gated pipeline is adjudicated before its first step runs, so a refusal never leaves half a pipeline applied. Reach an approval-gated tool through an agent or an orchestration, which can park on the sign-off.

Not gated: a guardrail's own [context fetch](#guards-and-guardrail-context), and an [approved](./deciders.md#approvals) call (the filing guardrail already classified it and a human signed off on those exact arguments).

### Running a tighter posture in one project

There is no override resource: [attach](#attachment) a tighter guardrail at the project scope (`{ "class": "require_decision" }` forces sign-off on every call its agents make) or at one tool's scope. Stricter-wins means it can only tighten; other projects are untouched.

### Versioning

The policy uses the append-only archive that backs [agent versions](./agents.md#versioning-and-staged-rollout). Version 1 is written on create; every write that changes the `document` increments `version` and archives a `GuardrailVersion`. Approval items, activity entries and exceptions record the governing version.

Three writes archive nothing: a metadata-only edit (`name`, `description`, `context_tool_id`, `context_mode`); re-writing the document already held (compared structurally); restoring the version already live. `version_label` on a create or update annotates the version that write creates and is not itself a change.

A write may name the version it is changing (`expected_version`, or an `If-Match` header) and is refused with `409 VERSION_CONFLICT` when the resource has moved on — see [Concurrent Writes](../advanced/concurrent-writes.md).

| Operation | Endpoint |
| --- | --- |
| List versions, newest first | [`GET /api/v1/guardrails/{guardrail_id}/versions`](#list-archived-versions) |
| Fetch one version | [`GET /api/v1/guardrails/{guardrail_id}/versions/{version}`](/docs/api/guardrails/get-guardrail-version) |
| Roll back to a version | [`POST /api/v1/guardrails/{guardrail_id}/versions/{version}/restore`](/docs/api/guardrails/restore-guardrail-version) |

**Restore appends.** Restoring v1 of a guardrail at v2 writes v1's document as **v3**, so records citing v2 still resolve. It runs through the ordinary update path (re-validated), takes an optional `label`, and rolls back only the policy; `name`, `description` and the context binding are untouched.

Attachments reference the id, not a version, so a document edit takes effect everywhere at once; [dry-run](#dry-run-evaluation) it first. There is no release/canary layer: splitting traffic across two policies would under-enforce one.

### Deletion

A guardrail cannot be deleted while attached: [`DELETE /api/v1/guardrails/{guardrail_id}`](/docs/api/guardrails/delete-guardrail) returns `409` listing the tools, agents and projects whose `guardrail_ids` reference it. Each must be detached first (`guardrails:DetachGuardrail`, see [Attachment](#attachment)). A dangling reference met at evaluation time fails closed as `require_decision`.

### Dry-run Evaluation

[`POST /api/v1/guardrails/{guardrail_id}/evaluate`](/docs/api/guardrails/evaluate-guardrail) runs the full evaluation pipeline (`class`, guard, context tool per `context_mode`, live `runtime.*`) against caller-supplied `args` and `guardrail_context`, and returns the [evaluation record](#evaluation-audit-record) a real call would produce. Nothing executes or is filed. Pass an optional `tool_id` to resolve `runtime.tools.*`; the context tool receives the same [`call` input](#guards-and-guardrail-context) a real call sends, built from `args` and `tool_id`. An unresolvable `runtime.*` key fails closed as at runtime. Use it before attaching a document, or before editing a widely attached one.

### Evaluation Audit Record

Every evaluation writes a `guardrail_evaluation` activity entry and stamps the generation/run record:

```json
{
  "kind": "guardrail_evaluation",
  "guardrail_id": "guard_V1StGXR8Z5jdHi6B",
  "guardrail_version": 3,
  "scope": "tool",
  "tool": "update-budget",
  "action": "update-budget",
  "class": "guard",
  "outcome": "execute",
  "guard_result": true,
  "context_source": "merged",
  "context_snapshot": {
    "args.amount": 450,
    "context.max_daily_budget": 500,
    "context.cost_ceiling": 1000,
    "runtime.projects.cost_usd.24h": 812.4
  },
  "agent_id": "agent_V1StGXR8Z5jdHi6B",
  "orchestration_run_id": "orch_run_V1StGXR8Z5jdHi6B",
  "generation_id": "gen_V1StGXR8Z5jdHi6B"
}
```

- `tool` / `action` name the call being classified; both are `null` for a call with no tool in scope.
- `outcome` is one of `execute` \| `require_decision` \| `block` \| `trip`.
- `class` is the resolved class; when the `class` expression returned an invalid value it is the applied `default_class`.
- `scope` records where this guardrail was attached: `project` \| `agent` \| `tool`. One record per applying guardrail; the enacted `outcome` is the strictest across them.
- `context_source` records where the effective context came from: `caller` \| `tool` \| `merged` \| `none`.
- `guard_result` is the guard expression's boolean outcome; `null` when the document has no guard or the call did not classify as `guard`.
- `context_snapshot` is a flat map of only the vars the evaluation referenced, keyed by fully-qualified path and frozen at evaluation-time value (an iterator's element vars are covered by the iterated array's own entry); unreferenced (possibly sensitive) context is never recorded.

Evaluations that changed the call's outcome (`require_decision`, `block`, `trip`; not `execute`) are also mirrored into the [audit log](./audit-log.md#system-originated-entries) as a platform-originated entry (`action: guardrails:Evaluate`, `detail.kind: guardrail_evaluation`); a `require_decision` entry also carries the opened `decision_id`.

### Formation resource

A `guardrail` [formation](./formations.md) resource (`GuardrailResourceProperties`) takes the fields of [Create a guardrail](#create-a-guardrail) with every `document` field flattened to a top-level property: `name`, `description`, `class`, `default_class`, `guard`, `expires_in`, `context_tool_id`, `context_mode`. `context_tool_id` may be a `{ "ref": "ResourceName" }` to a `tool` resource in the same template, and a tool or agent resource can attach it via `guardrail_ids: [{ "ref": "ResourceName" }]`. The document fields are recombined into one `document` write on every create/update, so an update omitting one drops it (matching [`PATCH /api/v1/guardrails/{guardrail_id}`](/docs/api/guardrails/update-guardrail)'s full-replace semantics for `document`).

### Who may act on a guardrail

Every route that acts on one guardrail — read it, change it, delete it, dry-run
it, or read and restore its versions — is authorized against **that guardrail's**
SRN, `srn:project/<project_id>/guardrail/<guardrail_id>`, not against the project. A
policy may therefore name the guardrails it covers:

```json
{
  "statement": [
    {
      "effect": "Allow",
      "action": ["guardrails:GetGuardrail", "guardrails:EvaluateGuardrail"],
      "resource": ["srn:project/proj_V1StGXR8Z5jdHi6B/guardrail/guard_V1StGXR8Z5jdHi6B"]
    }
  ]
}
```

Refusals keep the shapes [IAM](./iam.md#what-a-denial-looks-like) defines: a read the caller may not perform, and sees through no other read it holds, is `404` (a guardrail it may not see does not announce itself), a write or an evaluation is `403`. A resource outside a scoped credential's project is `404` to it on every route, and `403 API_KEY_PROJECT_SCOPE` only answers a request that names another project. A write on a resource in a project none of the caller's policies name is `404` too — the same answer their read would get, so a refusal never confirms existence across a tenant boundary.

Listing guardrails stays project-scoped: [`GET /api/v1/guardrails`](/docs/api/guardrails/list-guardrails) asks whether the caller may list guardrails in a project at all, so a policy that names individual guardrails grants no listing.

## Examples

### Create a guardrail

`guard` below 500, `require_decision` at or above; executes autonomously only while 24h spend stays under 1000.

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine create-guardrail \
  --name "Budget Update Guardrail" \
  --document '{
    "default_class": "require_decision",
    "class": { "if": [{ "<": [{ "var": "args.amount" }, 500] }, "guard", "require_decision"] },
    "guard": { "<": [{ "var": "runtime.projects.cost_usd.24h" }, 1000] }
  }'
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
import { NaturaliEngineClient } from '@naturali/engine-sdk';
const naturaliEngine = new NaturaliEngineClient({
  baseUrl: 'https://api.example.com',
  token: 'sk_...',
});

const { data, error } = await naturaliEngine.guardrails.createGuardrail({
  body: {
    name: 'Budget Update Guardrail',
    document: {
      default_class: 'require_decision',
      class: { if: [{ '<': [{ var: 'args.amount' }, 500] }, 'guard', 'require_decision'] },
      guard: { '<': [{ var: 'runtime.projects.cost_usd.24h' }, 1000] },
    },
  },
});
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST https://api.example.com/api/v1/guardrails \
  -H "Authorization: Bearer <admin-token>" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Budget Update Guardrail",
    "document": {
      "default_class": "require_decision",
      "class": { "if": [{ "<": [{ "var": "args.amount" }, 500] }, "guard", "require_decision"] },
      "guard": { "<": [{ "var": "runtime.projects.cost_usd.24h" }, 1000] }
    }
  }'
```

</TabItem>
</Tabs>

### Dry-run a guardrail before attaching

Preview the outcome the guardrail above would make; nothing executes or is filed:

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine evaluate-guardrail \
  --guardrail-id guard_V1StGXR8Z5jdHi6B \
  --args '{"amount": 450}'
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data, error } = await naturaliEngine.guardrails.evaluateGuardrail({
  path: { guardrail_id: 'guard_V1StGXR8Z5jdHi6B' },
  body: { args: { amount: 450 } },
});
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST https://api.example.com/api/v1/guardrails/guard_V1StGXR8Z5jdHi6B/evaluate \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{ "args": { "amount": 450 } }'
```

</TabItem>
</Tabs>

The response is the would-be [evaluation record](#evaluation-audit-record): class `guard`, passing guard, `runtime.projects.cost_usd.24h` resolved live:

```json
{
  "class": "guard",
  "outcome": "execute",
  "guard_result": true,
  "context_source": "none",
  "context_snapshot": {
    "args.amount": 450,
    "runtime.projects.cost_usd.24h": 812.4
  }
}
```

### Attach a guardrail

Attach to a tool (below), to an agent (`naturali-engine update-agent --agent-id agent_01 --guardrail-ids …`) or to a project (`naturali-engine update-project --project-id proj_01 --guardrail-ids …`); see [Attachment](#attachment).

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine update-tool \
  --tool-id tool_01 \
  --guardrail-ids guard_V1StGXR8Z5jdHi6B guard_9f3Kd2Lm0PqRsT4u
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data, error } = await naturaliEngine.tools.updateTool({
  path: { tool_id: 'tool_01' },
  body: { guardrail_ids: ['guard_V1StGXR8Z5jdHi6B', 'guard_9f3Kd2Lm0PqRsT4u'] },
});
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X PATCH https://api.example.com/api/v1/tools/tool_01 \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{"guardrail_ids": ["guard_V1StGXR8Z5jdHi6B", "guard_9f3Kd2Lm0PqRsT4u"]}'
```

</TabItem>
</Tabs>

### Pass guardrail context on a generation

The application supplies the `context.*` values; a `context_tool_id`'s output is combined over this object per `context_mode`.

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine create-agent-generation --wait true \
  --agent-id agent_01 \
  --messages '[{"role":"user","content":"Raise the campaign budget to 450"}]' \
  --guardrail-context '{"max_daily_budget": 500, "cost_ceiling": 1000}'
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data, error } = await naturaliEngine.agents.createAgentGeneration({
  path: { agent_id: 'agent_01' },
  query: { wait: true },
  body: {
    messages: [{ role: 'user', content: 'Raise the campaign budget to 450' }],
    guardrail_context: { max_daily_budget: 500, cost_ceiling: 1000 },
  },
});
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST https://api.example.com/api/v1/agents/agent_01/generate?wait=true \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{
    "messages": [{ "role": "user", "content": "Raise the campaign budget to 450" }],
    "guardrail_context": { "max_daily_budget": 500, "cost_ceiling": 1000 }
  }'
```

</TabItem>
</Tabs>

### List archived versions

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine list-guardrail-versions --guardrail-id guard_V1StGXR8Z5jdHi6B
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data, error } = await naturaliEngine.guardrails.listGuardrailVersions({
  path: { guardrail_id: 'guard_V1StGXR8Z5jdHi6B' },
});
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X GET https://api.example.com/api/v1/guardrails/guard_V1StGXR8Z5jdHi6B/versions \
  -H "Authorization: Bearer <admin-token>"
```

</TabItem>
</Tabs>
