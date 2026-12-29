---
description: 'Deciders: versioned question sets in the OpenAI Decisions API shape, answered by an agent, a tool or a person, producing append-only decisions.'
---

import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';

# Deciders

A decider is a named, versioned question set. Evaluated against an input, it produces a **decision**: one answer per question, each confined to the answer space the question declares, recorded append-only.

## Overview

Getting a machine-readable judgment out of an agent otherwise means configuring an `output_schema` and remembering, at every call site, which schema and which prompt produced the answer. A decider makes the judgment a resource: the questions are stored and versioned, the caller supplies only the input, and every decision names the version it was answered under.

- **The questions come from the decider**, never from the request, so no call site can widen what is judged. A one-off judgment sends its own questions instead; see [Inline questions](#inline-questions).
- **Every answer is confined** to its question's answer space: naturali engine compiles the questions to the schema the answer must satisfy and refuses anything outside it.
- **An orchestration waits on a decision**: its [`decision` node](./orchestrations.md#decision-nodes) opens one on a decider, on inline questions or on a proposed action, sourced on the run, and the answer or expiry resumes the run.
- **A decision is append-only**: its `answers` are written once, when it settles, and never rewritten.
- **Three answerers**: a tool-less agent, which naturali engine prompts; a tool, which receives the questions and answers them — a classifier, a calibrated model or any endpoint of your own; or a person, who answers a `pending` decision. A machine's decider can [escalate](#escalation) a decision to a person.
- **An approval is a decision**: a guardrail that requires a decision on a tool call, an orchestration `decision` node's `proposed_action` and a `requires_approval` task transition each open one holding a single `approval` question, and resume on its answer or expiry; see [Approvals](#approvals).
- **The shapes are OpenAI's Decisions API**: questions, input and answers are those of its request and response, so a tool that forwards to `https://api.openai.com/v1/decisions`, with `model` as a preset parameter, answers a decider unchanged.

How authority is formed, stored and narrowed: [The Permission Model](../advanced/permission-model.md).

## Related Tutorials

- [Route Work with a Decider](/docs/tutorials/route-work-with-a-decider) — a tool-backed decider applies rules to a customer's actor tags, and an orchestration branches on its answer
- [Grade an Eval with a Decider](/docs/tutorials/grade-an-eval-with-a-decider) — a decider backed by TypeSafe Jev reviews a live reply, then grades every item of an eval
- [Answer a Decider with OpenAI's Decisions API](/docs/tutorials/answer-a-decider-with-openai) — an `http` tool forwards a decider's questions to OpenAI
- [Approval Gates - Step 7 (Approve it — the run resumes)](/docs/tutorials/approval-gate#step-7--approve-it--the-run-resumes) — an orchestration `decision` node waits on a decision
- [Gate a Dangerous Tool with Guardrails - Step 9 (A call that requires a decision parks for sign-off)](/docs/tutorials/gate-a-tool-with-guardrails#step-9--a-call-that-requires-a-decision-parks-for-sign-off)
- [Close the Monthly Books - Step 11 (Sign off: the human decides, the guard has the last word)](/docs/tutorials/close-the-monthly-books#step-11--sign-off-the-human-decides-the-guard-has-the-last-word) — a `requires_approval` transition's decision

> See the [Permissions Reference](../permissions.md) for the IAM action strings for this module.

## Data Model

### Decider

| Field         | Type     | Description                                                                                                       |
| ------------- | -------- | ----------------------------------------------------------------------------------------------------------------- |
| `id`          | string   | Public identifier (e.g. `dcd_…`)                                                                                  |
| `project_id`  | string   | ID of the owning project                                                                                          |
| `name`        | string   | Human-readable name, unique per project                                                                           |
| `description` | string   | Optional                                                                                                          |
| `answerer`    | object   | `{ type, id }`: who answers; see [Answerers](#answerers)                                                          |
| `version`     | integer  | The version of the question set and escalation; see [Versions](#versions)                                         |
| `questions`   | array    | 1 to 20 [questions](#questions), in the order the model is shown them                                             |
| `escalation`  | object   | `{ when, expires_in }`, or null; see [Escalation](#escalation)                                                    |
| `policy_ids`  | string[] | Required for an agent or tool answerer. The policies it acts under; see [Decision authority](#decision-authority) |
| `created_at`  | string   | ISO 8601 creation timestamp                                                                                       |
| `updated_at`  | string   | ISO 8601 last-updated timestamp                                                                                   |

### Decision

| Field             | Type    | Description                                                                                                      |
| ----------------- | ------- | ---------------------------------------------------------------------------------------------------------------- |
| `id`              | string  | Public identifier (e.g. `dec_…`)                                                                                 |
| `project_id`      | string  | ID of the owning project                                                                                         |
| `decider_id`      | string  | The decider asked; kept after the decider is deleted. Null for an [inline](#inline-questions) decision           |
| `decider_version` | integer | The question-set version the decision was answered under. Null for an inline decision                            |
| `questions`       | array   | The questions an inline decision was answered under. Null for a decider's decision                               |
| `answerer`        | object  | `{ type, id }`: the answerer the decision was opened for                                                         |
| `status`          | string  | `queued` \| `running` \| `pending` \| `completed` \| `failed` \| `expired` \| `cancelled` ([Cancelled decisions](#cancelled-decisions)) |
| `input`           | any     | What is judged, on a decision a person may answer; null otherwise, and once [retention](#stored-input) purges it |
| `answers`         | array   | One [answer](#answers) per question, in question order. Null until the decision completes                        |
| `answers_by_name` | object  | The same answers keyed by question name. Null until the decision completes                                       |
| `answered_by`     | object  | `{ type, id, acts_for }`: the agent or tool, or the principal a person answered as. Null until completed         |
| `cancel_reason`   | string  | Why the caller that [cancelled](#cancelling-a-decision) the decision did; null when none said                    |
| `escalated_from`  | object  | `{ answerer, answers, error, generation_id }` when the decider [escalated](#escalation); null otherwise          |
| `expires_at`      | string  | Until when a person can answer; null on a decision that never waited on one, or asked with `expires_in: null`    |
| `error`           | object  | `{ code, message, meta? }` on a `failed` decision ([recorded failure](/docs/api#recorded-failures))              |
| `generation_id`   | string  | The generation that answered; its receipt carries what the decision cost. Null for a tool                        |
| `metadata`        | object  | Caller-owned annotations, written once with the decision                                                         |
| `proposed_action` | object  | `{ tool_id, action?, arguments }` an [approval](#approvals) asks about, frozen when opened; null otherwise and for a task transition |
| `reasoning`       | string  | Why the action was proposed; null on a decision opened through the API                                           |
| `evidence`        | object  | What supports the proposal                                                                                       |
| `predicted_impact` | string | The expected effect of running the action                                                                        |
| `dedup_key`       | string  | Shared by every decision on the same proposal; see [Duplicate proposals](#duplicate-proposals)                   |
| `previous_decision_id` | string | The latest rejected decision with this `dedup_key`, when the proposal recurred after it                     |
| `policy_version`  | string  | The `guardrail_id@version` that required the decision                                                          |
| `source`          | object  | `{ type, id, node?, transition?, resource? }`: the work the decision holds — `generation`, `orchestration_run`, `task` or `playbook_case` — and `resource`, its SRN; null on a decision opened through the API |
| `created_at`      | string  | ISO 8601 creation timestamp                                                                                      |
| `updated_at`      | string  | ISO 8601 last-updated timestamp                                                                                  |

A machine's input is **not stored** on the decision. One answered in the background waits encrypted until its evaluation starts or fails, and is then deleted; under [zero retention](./traces.md#zero-retention-mode) it is never stored. Put the id of what was judged in `metadata` (`{ "ticket_id": "ZD-48213" }`) to find a decision again.

`answers_by_name` lets a JSON Logic path read an answer by name — `answers_by_name.route.choice` — rather than by position, `answers.0.choice`.

### Questions

The question and answer shapes are those of OpenAI's Decisions API. `questions` is an array of 1 to 20 entries, shown to the model in that order. Every question has a `type`, a `name` and `instructions`:

| `type`      | Judges                    | Extra field                                                                                   |
| ----------- | ------------------------- | --------------------------------------------------------------------------------------------- |
| `predicate` | Whether a condition holds | —                                                                                             |
| `choice`    | Which option applies      | `choices`: 2 to 20 `{ value, description }`; each `value` unique within the question          |
| `score`     | Where it sits on a scale  | `levels`: 2 to 20 `{ label, description }`, ordered; a level is named by its zero-based index |
| `value`     | A free-form answer        | `schema`: a JSON Schema object the answer must satisfy; one that does not compile is refused  |

An `approval` question asks whether the decision's `proposed_action` runs. A decider may ask one `approval` question and no other, which makes it an [approval decider](#approval-deciders); a set mixing it with another question, and a decision's inline `questions` holding one, are `400 VALIDATION_FAILED`. See [Approvals](#approvals).

A `name` is unique within the set, starts with a letter or underscore and holds only letters, digits and underscores (at most 64). Every `value`, `label` and `description` is a non-empty string, and no field outside the table is accepted. A violation is `400 VALIDATION_FAILED`, naming the path.

### Answers

`answers` holds one entry per question, in question order, named after it:

| `type`      | Answer                                                                                                  |
| ----------- | ------------------------------------------------------------------------------------------------------- |
| `predicate` | `{ "type": "predicate", "name", "probability" }` — the probability, 0 to 1, the condition holds         |
| `choice`    | `{ "type": "choice", "name", "choice", "probabilities"?, "confidence"? }` — `choice` is a `value`       |
| `score`     | `{ "type": "score", "name", "score", "probabilities"?, "confidence"? }` — `score` is in 0 to levels − 1 |
| `value`     | `{ "type": "value", "name", "value" }` — `value` satisfies the question's `schema`                      |
| `approval`  | `{ "type": "approval", "name", "approved", "reason", "arguments" }` — `reason` and `arguments` null when none were given |

`probabilities` is a distribution over the answer space: `[{ "value": "billing", "probability": 0.8 }]` for a choice, `[{ "value": 1, "label": "Workaround exists", "probability": 0.7 }]` for a score, `value` being the level index and `label` the decider's. `probabilities` and `confidence` come only from a [tool answerer](#the-tool-backend); naturali engine carries them as supplied and does not vouch for their meaning. An agent answers a predicate `true` or `false`, recorded as `probability` 1 or 0, and a score with a level index.

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine create-decider \
  --project-id proj_… \
  --name support-triage \
  --policy-ids '["pol_…"]' \
  --answerer '{ "type": "agent", "id": "agent_…" }' \
  --questions '[
    {
      "type": "choice",
      "name": "route",
      "instructions": "Which team should own this ticket?",
      "choices": [
        { "value": "billing", "description": "Charges, refunds and invoices." },
        { "value": "technical", "description": "Errors and outages." }
      ]
    },
    {
      "type": "score",
      "name": "severity",
      "instructions": "How urgent is this ticket?",
      "levels": [
        { "label": "Cosmetic", "description": "Appearance only." },
        { "label": "Workaround exists", "description": "A task fails, but another way works." },
        { "label": "Blocked", "description": "No workaround." }
      ]
    },
    {
      "type": "predicate",
      "name": "needs_human",
      "instructions": "Must a person read this before any automated reply?"
    }
  ]'
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data, error } = await naturaliEngine.deciders.createDecider({
  body: {
    project_id: 'proj_…',
    name: 'support-triage',
    policy_ids: ['pol_…'],
    answerer: { type: 'agent', id: 'agent_…' },
    questions: [
      {
        type: 'choice',
        name: 'route',
        instructions: 'Which team should own this ticket?',
        choices: [
          { value: 'billing', description: 'Charges, refunds and invoices.' },
          { value: 'technical', description: 'Errors and outages.' },
        ],
      },
      {
        type: 'score',
        name: 'severity',
        instructions: 'How urgent is this ticket?',
        levels: [
          { label: 'Cosmetic', description: 'Appearance only.' },
          {
            label: 'Workaround exists',
            description: 'A task fails, but another way works.',
          },
          { label: 'Blocked', description: 'No workaround.' },
        ],
      },
      {
        type: 'predicate',
        name: 'needs_human',
        instructions: 'Must a person read this before any automated reply?',
      },
    ],
  },
});
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST https://api.example.com/api/v1/deciders \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{
    "project_id": "proj_…",
    "name": "support-triage",
    "policy_ids": ["pol_…"],
    "answerer": { "type": "agent", "id": "agent_…" },
    "questions": [
      {
        "type": "choice",
        "name": "route",
        "instructions": "Which team should own this ticket?",
        "choices": [
          { "value": "billing", "description": "Charges, refunds and invoices." },
          { "value": "technical", "description": "Errors and outages." }
        ]
      },
      {
        "type": "score",
        "name": "severity",
        "instructions": "How urgent is this ticket?",
        "levels": [
          { "label": "Cosmetic", "description": "Appearance only." },
          { "label": "Workaround exists", "description": "A task fails, but another way works." },
          { "label": "Blocked", "description": "No workaround." }
        ]
      },
      {
        "type": "predicate",
        "name": "needs_human",
        "instructions": "Must a person read this before any automated reply?"
      }
    ]
  }'
```

</TabItem>
</Tabs>

## Key Concepts

### Answerers

A decider declares `answerer`:

| `answerer`                             | Answers                                                                                               | Rules                                                               |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `{ "type": "agent", "id": "agent_…" }` | A [tool-less agent](#the-agent-runs-tool-less) of the project                                         | `policy_ids` required                                               |
| `{ "type": "tool", "id": "tool_…" }`   | A [callable tool](#the-tool-backend) of the project                                                   | `policy_ids` required                                               |
| `{ "type": "person" }`                 | A person, through [`POST /api/v1/decisions/{decision_id}/answer`](/docs/api/deciders/answer-decision) | No `id`, no `escalation`; see [A person answers](#a-person-answers) |

`id` is required for an agent or tool and refused for a person (`400 VALIDATION_FAILED`). `answerer` on [`PATCH /api/v1/deciders/{decider_id}`](/docs/api/deciders/update-decider) replaces the current one. The answerer is not part of the question set, so changing it leaves `version` alone.

Every create, update, version restore and formation apply needs the answerer's start action (`agents:CreateAgentGeneration` on the agent, `tools:CallTool` on the tool), even when the write leaves the answerer as it is: the [writer rule](./iam.md#the-writer-rule). One the writer lacks is `403 ACTION_NOT_HELD` (`meta.action`, `meta.resource`). A person answerer starts nothing and needs none.

### The agent runs tool-less

A decider's agent may carry no tool surface: no binding left active by `active_tool_ids`, and no `knowledge_config.write_memory_store_id`. A tool call is the only thing that parks a generation, and a decision has no route to resume one; nor may evaluating an input take a side effect the decision cannot record. Knowledge retrieval is inline, not a tool, and stays available.

The rule is checked when a decider is written and again when a decision is requested, since an agent is editable after a decider names it. Either refusal is `400 DECIDER_AGENT_NOT_TOOL_LESS`. A decider also keeps its agent from being deleted: [`DELETE /api/v1/agents/{agent_id}`](/docs/api/agents/delete-agent) answers `409 AGENT_HAS_DEPENDENTS` with `meta.decider_count`, even with `force=true`.

The agent stays thin: a model, a provider and, optionally, domain `instructions`. naturali engine supplies the rest per decision, so one agent can back many deciders.

### What the agent receives

For each decision naturali engine builds two things from the questions:

- **The output schema**: an object with one property per question name, all required — a boolean for a `predicate`, one of the `value`s for a `choice`, an integer from 0 to levels − 1 for a `score`, the question's own `schema` for a `value`. It replaces the agent's own `output_schema` for that generation.
- **The frame**: the input message, holding the questions with their instructions, choices, levels and value schemas, then the input. The agent's `instructions` remain the system prompt.

For the decider above and the input `I was charged twice.`, the frame reads:

```text
Answer every question below about the input that follows. Choose each answer only from the ones its question offers.

## Questions

### route (choice)
Which team should own this ticket?
Answer with one of these values:
- billing: Charges, refunds and invoices.
- technical: Errors and outages.

### severity (score)
How urgent is this ticket?
Answer with the number of the level that fits:
- 0: Cosmetic. Appearance only.
- 1: Workaround exists. A task fails, but another way works.
- 2: Blocked. No workaround.

### needs_human (predicate)
Must a person read this before any automated reply?
Answer true if the condition holds, false otherwise.

## Input

<input>

I was charged twice.

</input>
```

The frame is kept in the generation's transcript, so every decision's generation shows exactly what the model was given. Its wording belongs to naturali engine, not to the decider: `decider_version` tracks the questions, so a release that rewords the frame can move answers on an unchanged decider.

### Input

`input` takes the forms of OpenAI's Decisions API:

| Form           | Example                                                                                                                                                      | The agent is shown                                                        |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| A string       | `"I was charged twice."`                                                                                                                                     | The string as written                                                     |
| User messages  | `[{ "role": "user", "content": [{ "type": "input_text", "text": "Is this damaged?" }, { "type": "input_image", "image_url": "data:image/png;base64,…" }] }]` | The text of every message, joined; each image is attached after the frame |
| Any other JSON | `{ "customer_id": "act_…", "amount": 400 }`                                                                                                                  | Indented JSON                                                             |

An array whose every entry carries `role` is read as messages and held to that shape: `role` is `user`, `content` is a string or a list of `input_text` and `input_image` parts, and an image is a base64 data URL. Anything else in it is `400 VALIDATION_FAILED`. A request without `input` is `400` too. A tool receives `input` exactly as sent.

### The tool backend

A decider's answerer can be a [tool](./tools.md) instead of an agent. naturali engine calls it as it calls any tool — with its [egress](./tools.md#where-a-tool-may-reach-egress) rules, [preset parameters](./tools.md#preset-parameters), [output mapping](./tools.md#output-mapping) and guardrails — and reads its answer against the questions.

A decider's tool runs server-side with no `action`. A `client` tool has no caller to hand the call to, and an `mcp` tool, or a `builtin` tool whose `preset_parameters` name no `action`, needs one a decider does not carry: wrap it in a [`pipeline`](./tools.md#pipeline) step, which names one. A tool whose `preset_parameters` pin `input` or `questions` is refused as well, since presets are merged over what the decider sends. Each is `400 DECIDER_TOOL_NOT_CALLABLE`, checked when the decider is written and again when a decision is requested. A decider keeps its tool from being deleted: [`DELETE /api/v1/tools/{tool_id}`](/docs/api/tools/delete-tool) answers `409 TOOL_HAS_DEPENDENTS` with `meta.decider_count`.

The tool runs as whoever requested the decision. A `builtin` pipeline step calls the API with the requester's credential, so it reads and writes only what the requester may: a step whose call the requester may not make fails the decision with `PIPELINE_STEP_FAILED`.

The tool receives the request body of OpenAI's Decisions API without `model`: the input as sent and the questions as stored, with no frame.

```json
{
  "input": "I was charged twice.",
  "questions": [
    {
      "type": "choice",
      "name": "route",
      "instructions": "…",
      "choices": [
        { "value": "billing", "description": "…" },
        { "value": "technical", "description": "…" }
      ]
    }
  ]
}
```

It answers, after its own output mapping, with that API's response:

```json
{
  "answers": [
    {
      "type": "choice",
      "name": "route",
      "choice": "billing",
      "probabilities": [
        { "value": "billing", "probability": 0.8 },
        { "value": "technical", "probability": 0.2 }
      ],
      "confidence": 0.8
    },
    { "name": "severity", "score": 1.3 },
    { "name": "needs_human", "probability": 0.1 }
  ]
}
```

- The answer is a JSON object, or text that parses to one. Keys beside `answers` are ignored.
- `answers` answers every question exactly once, in any order; the decision stores them in question order. A `name` that names no question is refused.
- `type` is optional and must match the question's.
- A `predicate` carries `probability` (0 to 1). A `choice` carries `choice`, one of its values. A `score` carries `score`, a number from 0 to levels − 1: a tool may weigh levels into a value between two. A `value` carries `value`, which must satisfy the question's `schema`.
- A `choice` or `score` may carry `probabilities`, each entry a `value` (a choice value, or a level index) and a `probability`, no value twice, and `confidence` (0 to 1). A score entry's `label` is accepted and replaced by the decider's.
- Any other field is refused.

An answer outside that contract settles the decision `failed` with `DECISION_ANSWER_INVALID`, naming the answer and the field. A failed call settles it with the tool's own code, such as `TOOL_HTTP_ERROR`.

### Answering with OpenAI's Decisions API

Since the tool receives the request body of OpenAI's Decisions API and answers in its response, an `http` tool that forwards to `https://api.openai.com/v1/decisions`, with `model` as a [preset parameter](./tools.md#preset-parameters), answers a decider unchanged ([tutorial](/docs/tutorials/answer-a-decider-with-openai)):

```json
{
  "name": "openai-decisions",
  "type": "http",
  "execute": {
    "url": "https://api.openai.com/v1/decisions",
    "method": "POST",
    "headers": { "Authorization": "Bearer {{secret:sec_…}}" }
  },
  "preset_parameters": { "model": "gpt-6-luna" }
}
```

### Bridging an engine with a pipeline

A judgment engine that speaks almost this shape — `questions` in, `answers` out, but its own spelling for a field — is bridged with a [`pipeline`](./tools.md#pipeline) tool rather than code: a step's `input` rewrites the request, and the pipeline's `output` rewrites the answer. For an engine that takes the input as `text` and answers each question in a `results` map keyed by name, with a predicate's probability as `p_true`:

```json
{
  "name": "engine-triage",
  "type": "pipeline",
  "pipeline": {
    "steps": [
      {
        "id": "call",
        "tool_id": "tool_…",
        "input": {
          "text": { "var": "input.input" },
          "questions": { "var": "input.questions" }
        }
      }
    ],
    "output": {
      "answers": [
        {
          "name": "route",
          "choice": { "var": "steps.call.results.route.choice" },
          "probabilities": { "var": "steps.call.results.route.probabilities" }
        },
        {
          "name": "needs_human",
          "probability": { "var": "steps.call.results.needs_human.p_true" }
        }
      ]
    }
  }
}
```

The output names each answer field, which is what leaves the engine's own extras behind. It also names each question: a question added to the decider later fails its decisions on the missing answer until the pipeline names it too.

### Versions

`version` starts at 1 and increments on every write that changes `questions` or `escalation`; each version's question set and escalation are archived. A rename, a new description, a new answerer or a rewrite of what the decider already holds leaves it alone. Because every decision names its `decider_version`, rewording a level never reinterprets an earlier answer: read the questions a decision was answered under with [`GET /api/v1/deciders/{decider_id}/versions/{version}`](/docs/api/deciders/get-decider-version).

[`PATCH /api/v1/deciders/{decider_id}`](/docs/api/deciders/update-decider) takes `expected_version` (or `If-Match`) and answers `409 VERSION_CONFLICT` on a stale one. [`POST /api/v1/deciders/{decider_id}/versions/{version}/restore`](/docs/api/deciders/restore-decider-version) writes an archived question set and escalation back as a new version.

### Decision authority

A decision's agent or tool runs under the decider's `policy_ids`, capped by the caller who requests it: a decision whose answerer the decider's grant may not start (`agents:CreateAgentGeneration` or `tools:CallTool`) is refused `403 ACTION_NOT_HELD` before it is recorded, even when the caller may start it. Starting the answerer is then checked under the grant capped by the caller, so the caller needs `deciders:CreateDecision` and the answerer's start action, else the decision fails `FORBIDDEN`; every nested action stays capped by both. `policy_ids` are not part of the question set: changing them leaves `version` alone, and the next decision reads them. The decider's `policy_ids` are a grant: [Grant and caps](./iam.md#grant-and-caps). An [inline decision](#inline-questions) has no decider and runs as its caller.

Every create, update, restore and formation apply needs the answerer's start action (`agents:CreateAgentGeneration` or `tools:CallTool`): the [writer rule](./iam.md#the-writer-rule). Attaching a policy needs a writer who holds every grant it carries inside the project, else `403 POLICY_GRANT_NOT_HELD` (`meta.ungranted`); an agent or tool answerer without `policy_ids` is `400 VALIDATION_FAILED`, and deleting a policy one still names is `409 POLICY_HAS_DEPENDENTS`.

### Requesting a decision

[`POST /api/v1/deciders/{decider_id}/decisions`](/docs/api/deciders/create-decision) takes `input`, optional `metadata`, `wait` and, for a person answerer, `expires_in`. A machine's decision is a run: with `wait` omitted it is `201` in `status: queued`, and with `wait: true` it is `201` settled. Poll [`GET /api/v1/decisions/{decision_id}`](/docs/api/deciders/get-decision) or subscribe to the events below; see [Synchronous & Asynchronous Execution](../advanced/sync-and-async.md#two-combinations-that-are-resolved-for-you) for the contract, including how a [`builtin` tool](./tools.md#data-model) or MCP call waits.

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine create-decision \
  --decider-id dcd_… \
  --input 'I was charged twice for the same order.' \
  --metadata '{ "ticket_id": "ZD-48213" }' \
  --wait true
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data, error } = await naturaliEngine.deciders.createDecision({
  path: { decider_id: 'dcd_…' },
  body: {
    input: 'I was charged twice for the same order.',
    metadata: { ticket_id: 'ZD-48213' },
    wait: true,
  },
});
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST https://api.example.com/api/v1/deciders/dcd_…/decisions \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{
    "input": "I was charged twice for the same order.",
    "metadata": { "ticket_id": "ZD-48213" },
    "wait": true
  }'
```

</TabItem>
</Tabs>

A settled agent decision on the decider above reads:

```json
{
  "id": "dec_…",
  "decider_id": "dcd_…",
  "decider_version": 1,
  "questions": null,
  "status": "completed",
  "answers": [
    { "type": "choice", "name": "route", "choice": "billing" },
    { "type": "score", "name": "severity", "score": 1 },
    { "type": "predicate", "name": "needs_human", "probability": 0 }
  ],
  "answers_by_name": {
    "route": { "type": "choice", "name": "route", "choice": "billing" },
    "severity": { "type": "score", "name": "severity", "score": 1 },
    "needs_human": {
      "type": "predicate",
      "name": "needs_human",
      "probability": 0
    }
  },
  "metadata": { "ticket_id": "ZD-48213" }
}
```

Everything that can refuse the request runs before the decision is written, so a refusal is never a polled failure: invalid `input` or questions, the agent's tool surface or a tool that cannot answer (`400`), a [paused project](./projects.md) (`409 PROJECT_PAUSED`) and, for an agent, quota admission (`429 QUOTA_EXCEEDED`). A payer that cannot pay for the answer ([spend bindings](./spend-bindings.md#refusing-spend), [actor spend bindings](./actor-spend-bindings.md#refusing-spend)) settles the decision `failed` with the refusal as its `error`; a playbook node or orchestration run waiting on it [pauses](./iam.md#steps-of-internal-work), and asks a new decision on resume.

A decision that settles `failed` carries the reason in `error.code` — for example `DECISION_ANSWER_INVALID` when the agent or tool answered outside the answer space. Failure is terminal: request a new decision.

[`GET /api/v1/decisions`](/docs/api/deciders/list-decisions) lists a project's decisions, filtered by `decider_id`, `status`, `answerer_type`, `source_type`, `expires_from` / `expires_to` (both inclusive) and `metadata`; `status=pending` answers everything waiting on a person. `metadata` is a [structured filter](./documents.md#metadata-filters) over the decision's `metadata`, as JSON: `{"product":"track"}` keeps only the decisions whose `metadata` holds `product: "track"`, so a product that tags the decisions it opens lists its own.

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine list-decisions --project-id proj_… --metadata '{"product":"track"}'
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data, error } = await naturaliEngine.deciders.listDecisions({
  query: { project_id: 'proj_…', metadata: JSON.stringify({ product: 'track' }) },
});
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -G https://api.example.com/api/v1/decisions \
  -H "Authorization: Bearer <token>" \
  --data-urlencode 'project_id=proj_…' \
  --data-urlencode 'metadata={"product":"track"}'
```

</TabItem>
</Tabs>

Deleting a decider leaves its decisions in place; its `pending` ones settle `expired`, since their questions go with it.

### A person answers

A decision whose answerer is a person is written `pending` and runs nothing: `201` answers it whatever `wait` says, with `input` stored and `expires_at` `expires_in` seconds ahead (default 86400, from 60 to 2592000). `expires_in: null` sets no deadline: `expires_at` is null and the decision never expires, so it waits until it is answered or [cancelled](#cancelling-a-decision). `expires_in` on an agent or tool answerer, `null` included, is `400 VALIDATION_FAILED`.

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine create-inline-decision \
  --project-id proj_… \
  --answerer '{ "type": "person" }' \
  --questions '[{ "type": "predicate", "name": "approve", "instructions": "Ship the release?" }]' \
  --input 'Release 1.4.0' \
  --expires-in null
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data, error } = await naturaliEngine.deciders.createInlineDecision({
  body: {
    project_id: 'proj_…',
    answerer: { type: 'person' },
    questions: [{ type: 'predicate', name: 'approve', instructions: 'Ship the release?' }],
    input: 'Release 1.4.0',
    expires_in: null,
  },
});
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST https://api.example.com/api/v1/decisions \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{
    "project_id": "proj_…",
    "answerer": { "type": "person" },
    "questions": [{ "type": "predicate", "name": "approve", "instructions": "Ship the release?" }],
    "input": "Release 1.4.0",
    "expires_in": null
  }'
```

</TabItem>
</Tabs>

[`POST /api/v1/decisions/{decision_id}/answer`](/docs/api/deciders/answer-decision) takes exactly one answer per question, in any order:

| `type`      | Answer                                      |
| ----------- | ------------------------------------------- |
| `predicate` | `{ "name", "probability" }`, 0 or 1         |
| `choice`    | `{ "name", "choice" }`, one of its `value`s |
| `score`     | `{ "name", "score" }`, a level index        |
| `value`     | `{ "name", "value" }`, satisfying `schema`  |
| `approval`  | `{ "name", "approved", "reason"?, "arguments"? }`; `reason` required when `approved` is false, `arguments` on an approval only |

The answers are stored in `answers` and `answers_by_name` in the shape a machine's have, `answered_by` names the principal that answered (`user`, `api_key`, …) and whom it acted for, and the decision is `200` `completed`. Holding `deciders:AnswerDecision` on the decision is what lets a caller answer, whatever kind of principal it is.

| Refusal                                                                                  | Status                                   |
| ---------------------------------------------------------------------------------------- | ---------------------------------------- |
| An answer outside its space, missing, repeated or naming no question; nothing is written | `400 VALIDATION_FAILED`, naming the path |
| A rejection without `reason`                                                             | `400 VALIDATION_FAILED`                  |
| Edited `arguments` that are not an object, fail the tool's schema, or on no proposed action | `400 DECISION_INVALID_EDIT`           |
| The decision answered by the work it holds                                               | `403 DECISION_SELF_ANSWER`               |
| The decision is not `pending`, or was `cancelled`                                        | `409 DECISION_NOT_PENDING`               |
| The decision is past `expires_at`, or expired                                            | `409 DECISION_EXPIRED`                   |

A sweep settles a `pending` decision past `expires_at` as `expired`; it can never be answered after.

#### Whose decision it is

A decision belongs to the actor whose work it holds: a `playbook_case` source's case actor, a `generation` source's session actor. A request serving an actor ([an actor access token](./actor-tokens.md#calling-the-api-as-the-actor), an `On-Behalf-Of` assertion, a session turn's `builtin` call) reads and answers only that actor's decisions: any other, one opened through the API included, is `404` on [`GET /api/v1/decisions/{decision_id}`](/docs/api/deciders/get-decision) and [`POST /api/v1/decisions/{decision_id}/answer`](/docs/api/deciders/answer-decision), and left out of [`GET /api/v1/decisions`](/docs/api/deciders/list-decisions) and [`GET /api/v1/decisions/recurrences`](/docs/api/deciders/list-decision-recurrences). A person signed in as an actor answers their own playbook cases' decisions, never another person's.

#### Asked from an agent's turn

An agent asks a person through a `builtin` tool calling [`POST /api/v1/decisions`](/docs/api/deciders/create-inline-decision) or [`POST /api/v1/deciders/{decider_id}/decisions`](/docs/api/deciders/create-decision). The decision's `source` is `{ "type": "generation", "id": "gen_…" }`, and the call answers `{ "status": "pending_decision", "decision_id": "dec_…", "expires_at": "…" }` as the tool result, so the generation completes its turn. The answer starts a [continuation generation](./agents.md#continuation-chains) whose message carries `{ "status": "completed", "decision_id", "answers_by_name" }`. An expiry ends the chain unless the agent sets `on_decision_expiry: "react"` ([Agents → Decision Expiry](./agents.md#decision-expiry)), which continues with `{ "status": "expired", "decision_id" }`. A decision a machine answers in the call, or one escalated to a person, is the tool result as is.

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine answer-decision \
  --decision-id dec_… \
  --answers '[
    { "name": "route", "choice": "billing" },
    { "name": "severity", "score": 1 },
    { "name": "needs_human", "probability": 0 }
  ]'
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data, error } = await naturaliEngine.deciders.answerDecision({
  path: { decision_id: 'dec_…' },
  body: {
    answers: [
      { name: 'route', choice: 'billing' },
      { name: 'severity', score: 1 },
      { name: 'needs_human', probability: 0 },
    ],
  },
});
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST https://api.example.com/api/v1/decisions/dec_…/answer \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{
    "answers": [
      { "name": "route", "choice": "billing" },
      { "name": "severity", "score": 1 },
      { "name": "needs_human", "probability": 0 }
    ]
  }'
```

</TabItem>
</Tabs>

### Approvals

A wait on an approval is a decision the engine opens, answered by a person or by a guardrail's [approval decider](#approval-deciders), holding one `approval` question about a frozen `proposed_action`, or about frozen inputs. Four producers open one, each recorded in `source`:

| Producer                                                                                          | `source`                                         | On approval                                              |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------ | -------------------------------------------------------- |
| A [guardrail](./guardrails.md) requiring a decision on an agent's tool call                       | `{ "type": "generation", "id": "gen_…" }`        | The tool runs; a continuation reports the result         |
| An orchestration [`decision` node](./orchestrations.md#decision-nodes) with `proposed_action`, or a guarded `tool` node  | `{ "type": "orchestration_run", "id", "node" }`  | The run follows the node's `approved` edge               |
| A [`requires_approval`](./workflows.md#approval-gated-transitions) task transition                 | `{ "type": "task", "id", "transition" }`         | The transition fires as the `approval` principal         |
| A playbook [`decision` node](./playbooks.md#decision-nodes) whose inputs are complete               | `{ "type": "playbook_case", "id", "node" }`      | The node is confirmed, and the nodes reading it run      |

`expires_at` comes from the expiry the producer declares (a guardrail's or node's `expires_in`, 24 hours otherwise); a playbook `decision` node's decision has none unless the node declares `expires_in`. `proposed_action`, `reasoning`, `evidence` and `predicted_impact` are frozen when it opens; later state never changes what the answerer sees. A task transition proposes no action: its `proposed_action` is null and `source` names the transition. A playbook node proposes no action either: `input` holds the node's inputs as read, and a change to any of them [cancels](#cancelled-decisions) the decision.

```json
{
  "id": "dec_V1StGXR8Z5jdHi6B",
  "status": "pending",
  "answerer": { "type": "person" },
  "questions": [{ "type": "approval", "name": "approval", "instructions": "Approve or reject the proposed action." }],
  "proposed_action": { "tool_id": "tool_…", "arguments": { "amount": 800 } },
  "reasoning": "…",
  "source": { "type": "orchestration_run", "id": "orch_run_…", "node": "review" },
  "expires_at": "2026-12-13T13:00:00Z"
}
```

#### Approval deciders

A decider whose `questions` hold one `approval` question and no other approves the calls a [guardrail](./guardrails.md#who-decides) that names it in `decider_id` holds. Its decision carries the held call's `proposed_action` and `source`, and its answerer is the decider's: a person, or an agent or tool that receives `{ proposed_action, reasoning, evidence, predicted_impact }` as `input` and answers `{ "name", "approved", "reason"?, "arguments"? }`. Its [escalation](#escalation) hands the decision to a person as for any decider.

- A machine's `arguments` are held to the same rules as a person's edit ([Answering an approval](#answering-an-approval)): an edit the tool refuses fails the decision with `DECISION_INVALID_EDIT` and the call never runs. Empty `arguments` (`{}`) edit nothing, so the proposed arguments run.
- It decides only a held call: requesting a decision of it ([`POST /api/v1/deciders/{decider_id}/decisions`](/docs/api/deciders/create-decision), a playbook or orchestration node, an eval scorer) is `400 VALIDATION_FAILED` with `meta.decider_id`.
- While a guardrail names it, an update replacing its `questions` with anything but one `approval` question is `400 VALIDATION_FAILED` (`meta.field: questions`, `meta.guardrail_ids`), and deleting it is `409 DECIDER_HAS_DEPENDENTS`.

#### Answering an approval

[`POST /api/v1/decisions/{decision_id}/answer`](/docs/api/deciders/answer-decision) with `{ "name": "approval", "approved": true }` approves; `approved: false` rejects and needs a `reason`. Either way the decision is `completed`: the outcome is the answer, `answers_by_name.approval.approved`, never a status of its own.

- **Edit, then approve**: `arguments` on an approval replaces the proposed arguments. It must be a JSON object satisfying the tool's `parameters` schema, or a native tool's own input rules; one on a decision with no `proposed_action` is refused too (`400 DECISION_INVALID_EDIT`, the decision staying `pending`). The original stays in `proposed_action`, the edit in the answer.
- **`tool_context`** on the answer is forwarded to the approved action and the continuation turn, and to nothing else (see [Continuation identity](#continuation-identity)). It is held encrypted (under `SECRETS_ENCRYPTION_KEY`) until the continuation turn starts, so it survives a restart, then deleted, as it is when the turn never starts; no read returns it. The server-pinned identity keys (`session_id`, `actor_id`, `actor_external_id`) are dropped from it; a key that is not a valid header name is `400 INVALID_TOOL_CONTEXT_KEY` and nothing is answered.
- **Expiry is a hard gate**: the sweep settles a `pending` approval past `expires_at` as `expired`, and an answer past it is `409 DECISION_EXPIRED`. Of concurrent answers exactly one wins; the others are `409 DECISION_NOT_PENDING`.

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine answer-decision \
  --decision-id dec_… \
  --answers '[{ "name": "approval", "approved": true, "arguments": { "amount": 500 } }]'

naturali-engine answer-decision \
  --decision-id dec_… \
  --answers '[{ "name": "approval", "approved": false, "reason": "Over the refund limit." }]'
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data, error } = await naturaliEngine.deciders.answerDecision({
  path: { decision_id: 'dec_…' },
  body: {
    answers: [{ name: 'approval', approved: true, arguments: { amount: 500 } }],
  },
});
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST https://api.example.com/api/v1/decisions/dec_…/answer \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{ "answers": [{ "name": "approval", "approved": false, "reason": "Over the refund limit." }] }'
```

</TabItem>
</Tabs>

#### Approving from the chat

[`POST /api/v1/decisions/{decision_id}/ask`](/docs/api/deciders/ask-decision) asks a pending approval in the direct chat whose turn proposed the call, in the `text` you write. A yes there (`yes`, `sim` or `si`, alone, in any case) approves the call as proposed, and the turn goes on in the chat. Say in `text` what the call will do and how to answer: the engine adds nothing to it.

| What is sent | What happens |
| --- | --- |
| A yes from the actor whose turn proposed the call, after the question was sent and within 10 minutes, or before the decision's `expires_at` when sooner | The call is approved, once. `answered_by` is the principal that asked, with the actor in `acts_for` |
| Any other message, a no included | The question is over and the [channel](./channels.md) answers the message as usual. The decision stays `pending`, and a later yes approves nothing |
| A yes nobody asked for, after the question is over, from another person, or once the chat speaks as another actor | The agent reads it. Nothing is approved |

- Asking is checked as approving: it takes `deciders:AnswerDecision` on the decision and is refused to the work the decision holds. The yes is not checked again.
- A chat holds one question. Asking again, about this decision or another, ends the one before, as it ends whether to [link](./actor-auth.md#linking-a-channel-address) or [unlink](./actor-auth.md#unlinking-from-the-chat) the chat.
- `409 DECISION_NOT_ASKABLE` when no direct chat of an active channel proposed the call: another source, a group or server others read, or a chat bound to another actor since.
- `201` means the question is being sent. One the provider refuses is announced as [`channels.delivery_failed`](./channels.md#events), and no yes counts for it.

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine ask-decision \
  --decision-id dec_… \
  --text 'Refund order 1042 for $30? Reply YES within 10 minutes to approve.'
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data, error } = await naturaliEngine.deciders.askDecision({
  path: { decision_id: 'dec_…' },
  body: {
    text: 'Refund order 1042 for $30? Reply YES within 10 minutes to approve.',
  },
});
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST https://api.example.com/api/v1/decisions/dec_…/ask \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{ "text": "Refund order 1042 for $30? Reply YES within 10 minutes to approve." }'
```

</TabItem>
</Tabs>

#### Who may answer an approval

`deciders:AnswerDecision` decides who answers: any principal holding it on the decision may approve or reject, except the work the decision holds (below); there is no per-decision assignment. The check carries the action key `deciders:SourceType` — `generation`, `orchestration_run`, `task` or `playbook_case` — so a policy can grant answering by producer:

```json
{
  "effect": "Allow",
  "action": ["deciders:AnswerDecision"],
  "resource": ["srn:project/proj_…"],
  "condition": { "StringEquals": { "deciders:SourceType": "orchestration_run" } }
}
```

It also carries `deciders:Source`, the SRN of that work, the decision's `source.resource`. A policy narrows answering to one orchestration, workflow or playbook with a pattern on its parent:

| `source.type`       | `deciders:Source`                                                                      |
| ------------------- | -------------------------------------------------------------------------------------- |
| `generation`        | `srn:project/<project_id>/generation/<generation_id>`                                  |
| `orchestration_run` | `srn:project/<project_id>/orchestration/<orchestration_id>/orchestration_run/<run_id>` |
| `task`              | `srn:project/<project_id>/workflow/<workflow_id>/task/<task_id>`                       |
| `playbook_case`     | `srn:project/<project_id>/playbook/<playbook_id>/playbook_case/<case_id>`              |

```json
{
  "effect": "Allow",
  "action": ["deciders:AnswerDecision"],
  "resource": ["srn:project/proj_…/decision/*"],
  "condition": {
    "StringLike": { "deciders:Source": "srn:project/proj_…/orchestration/orch_…/*" }
  }
}
```

`deciders:SourceNode` is the id of the node that opened it, the decision's `source.node`: a playbook's `decision` node or an orchestration's. A `Deny` on it keeps one node's decision from a caller that answers the rest of the case's:

```json
{
  "effect": "Deny",
  "action": ["deciders:AnswerDecision"],
  "resource": ["srn:project/proj_…/decision/*"],
  "condition": {
    "StringLike": { "deciders:Source": "srn:project/proj_…/playbook/pbk_…/*" },
    "StringEquals": { "deciders:SourceNode": "sign_contract" }
  }
}
```

It is empty on a decision no node opened, so a `Deny` conditioned on it does not refuse that one.

A decision opened through the API carries every key empty, so an `Allow` conditioned on a source does not reach it and a `Deny` conditioned on one does not refuse it. One whose work was deleted carries no `deciders:Source`: an `Allow` conditioned on it does not reach it and a `Deny` conditioned on it applies.

- **The work a decision holds never answers it** (`403 DECISION_SELF_ANSWER`): a [`builtin`](./tools.md#builtin) `answer-decision` call, or a project key carrying the [`On-Behalf-Of`](./tools.md#writing-on-behalf-of-a-tool-call) of a tool call, made by that work. That work is, per `source.type`:

| `source.type`       | The work refused                                                                                                  |
| ------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `generation`        | Any generation of the [continuation chain](./agents.md#continuation-chains) whose call or question the decision holds |
| `orchestration_run` | The run, a child run under it, or an agent turn the run started                                                   |
| `task`              | The task, or an agent turn it started                                                                             |
| `playbook_case`     | The case's own work, and that of a case reading it as an upstream                                                 |

  Any other caller answers as its policies allow, a `builtin` call of another agent or run included, approvals too. An Expert's agent answers its case's decision on its person's word when its policies grant `deciders:AnswerDecision` under `deciders:SourceType` `playbook_case`. An [approval decider](#approval-deciders)'s own agent or tool answers its decision as any decider's answerer does.
- **Approving a task transition** also needs firing it: `tasks:TransitionTask` with [`tasks:Transition`](./iam.md#action-keys) on the task.
- **Editing the arguments** takes what making the call would, since the approved action executes under the **proposing** work's principal:

| Proposal                                                                  | Also required to edit                                                                                                                                                                                                  |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| any tool                                                                  | `tools:CallTool` on that tool                                                                                                                                                                                          |
| a `builtin` tool                                                          | the proposed action's own IAM action, anywhere in the project                                                                                                                                                          |
| [`write_memory`](./memories.md#write_memory-tool) (`native:write_memory`) | `memories:CreateMemory` **and** `memories:UpdateMemory` on the memory collection (`…/memory_store/<memory_store_id>/memory`) of the store the agent's `write_memory_store_id` names, with the store's tags as condition inputs; anywhere in the project when it names none |

An edit failing any check is `403 FORBIDDEN`; approving as proposed is unaffected.

#### How the work resumes

- **A `decision` node: the run parks** as `awaiting_input` with `required_action.decision_id`. The answer resumes it with the decision's `answers_by_name` as the node output, routing `approved` / `rejected` / `expired` edges; a rejection or expiry no edge handles fails the run ([Decision nodes](./orchestrations.md#decision-nodes)).
- **A playbook `decision` node: the node waits** with the decision in `decision_id`. An approval writes the node's `confirmation` entry, its output, and the nodes reading it run; a rejection writes its `rejection` entry with the `reason` and holds the node `rejected` until its inputs change; an expiry leaves it waiting until they do ([Decision nodes](./playbooks.md#decision-nodes)).
- **A task transition: the gate parks.** The task shows `pending_transition` and `pending_decision_id`, and no other transition fires until the decision settles. An approval fires the transition (its guard re-evaluated then); a rejection or expiry clears the gate and appends a note to the task's history. See [Workflows](./workflows.md#approval-gated-transitions).
- **A tool call: return-pending.** The held call returns `{ "status": "pending_decision", "decision_id": "dec_…", "expires_at": "…" }` as the **tool result**, and the generation completes its turn. The answer starts a **continuation generation** (linked by `initiator_generation_id`) that feeds the outcome back to the agent: on approval the frozen (or edited) arguments execute first and the tool's output becomes the outcome's `result`; on rejection nothing executes. **Expiry ends the chain** unless the agent sets `on_decision_expiry: "react"` ([Agents → Decision Expiry](./agents.md#decision-expiry)); the `expired` decision, its `decisions.expired` event and the auto-filed `decision_expired` exception are the record. When the original generation ran in a session or conversation, the continuation's messages append there, the outcome as a [platform notice](./conversations.md#platform-notices) that names no participant. The answer and the work it starts are stored together, so a restart loses neither: work not yet started runs in another process. An approved call interrupted **after** it started is never run again; the continuation tells the agent it may or may not have taken effect. A continuation interrupted after its model call began ends as [`GENERATION_INTERRUPTED`](./generations.md#lifecycle). The continuation runs the agent's own config, [`tool_choice`](./agents.md#tool-choice) included.

The outcome a continuation receives (a `decision` node's output is the decision's `answers_by_name` instead):

```json
{
  "decision": "approved",
  "decisionId": "dec_x1y2z3a4b5c6d7e8",
  "resolvedByPrincipalType": "user",
  "resolvedByPrincipalId": "user_a1b2c3d4e5f6g7h8",
  "editedArgs": { "amount": 450 },
  "reason": null,
  "result": null
}
```

`decision` is `approved`, `rejected` or `expired`; `result` is the executed tool output of an approved tool call.

#### Continuation identity

A continuation runs **under the authority the proposing generation stores**, never the answerer's: its starter's, narrowed by any caller who [resumed it with tool outputs](./generations.md#acting-principal). The continuation's [`builtin` tools](./tools.md#builtin) and the approved action execute under it, evaluated per request against current policies, so a chain started by a scoped API key never exceeds that key's policies. A proposing generation with no stored authority leaves the continuation none: its calls are refused with `409 WORK_AUTHORITY_MISSING`.

The approved action runs for the proposing turn's end user: its session and actor are stamped as `session_id`, `actor_id` and `actor_external_id`, and an [`oauth_connection`](./tools.md) tool sends that actor's token.

The proposing turn's [`tool_context`](./agents.md#tool-context) is not stored on the decision; the answerer supplies it on the answer, for a credential minted at decision time. It does not reach the arguments: a [preset](./tools.md#preset-parameters) runs with the value the proposal resolved and froze, over edited arguments too.

An approved `builtin` action is held to the proposing agent's [`policy_ids`](./agents.md#execution-identity) as they stand at decision time. A denied action does not run; its result is the [denial body](./iam.md#what-a-denial-looks-like). An approved [`write_memory`](./memories.md#write_memory-tool) call (`tool_id` `native:write_memory`) runs the agent's write path, held to the same `policy_ids`; any other `native:` `tool_id` is refused with an `error` result. An approved [inline tool](./agents.md#inline-ephemeral-tool-definitions) call (`tool_id` `inline:<name>`) has nothing to execute; its `result` is an `error`.

#### Duplicate proposals

A held tool call's decision carries a `dedup_key` derived from the agent, tool, action, resolved arguments and the identity the call runs as, so two end users proposing the same call get a decision each. While a decision with the key is `pending`, the same proposal gets that decision (its `decision_id` in the tool result). Once it settles, the proposal opens a fresh one; after a **rejection**, the fresh decision's `previous_decision_id` links back to it. A node's decision is not deduplicated; each run pauses once per `decision` node.

#### Recurrences

[`GET /api/v1/decisions/recurrences`](/docs/api/deciders/list-decision-recurrences) groups decisions by `dedup_key`, most recurrent first. Each group carries `agent_id`, `tool_id`, `count`, the `chain` oldest first (each `{ id, status, approved, reason }`) and the rejection `reasons` in order. Without `status`, only rejected approvals count; `status` counts every decision in those statuses. `min_count` (default `2`) is the floor. Grouping is exact-key only. A recurring rejection belongs in a [guardrail](./guardrails.md) `deny` or the agent's `instructions`, not in [memories](./memories.md#what-belongs-in-a-memory).

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine list-decisions --project-id proj_… --status pending --source-type generation
naturali-engine list-decision-recurrences --project-id proj_…
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const pending = await naturaliEngine.deciders.listDecisions({
  query: { project_id: 'proj_…', status: ['pending'], source_type: ['generation'] },
});
const recurrences = await naturaliEngine.deciders.listDecisionRecurrences({
  query: { project_id: 'proj_…' },
});
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl "https://api.example.com/api/v1/decisions?project_id=proj_…&status=pending&source_type=generation" \
  -H "Authorization: Bearer <token>"
curl "https://api.example.com/api/v1/decisions/recurrences?project_id=proj_…" \
  -H "Authorization: Bearer <token>"
```

</TabItem>
</Tabs>

### Cancelled decisions

A `pending` decision whose work no longer asks its question is settled `cancelled`, and `decisions.cancelled` fires: the inputs of the playbook [`decision` node](./playbooks.md#decision-nodes) it confirms changed, or its case was deleted. No answer leaves `cancelled`: answering is `409 DECISION_NOT_PENDING`, `meta.status: cancelled`. A changed input opens a new decision on the new inputs, named by the node's `decision_id`.

#### Cancelling a decision

[`POST /api/v1/decisions/{decision_id}/cancel`](/docs/api/deciders/cancel-decision) `{ reason? }` settles a decision opened through the API that is not yet settled (`queued`, `running` or `pending`) as `cancelled`, with `reason` in `cancel_reason`. `decisions.cancelled` fires, and a [task waiting on it](./workflows.md#task-dependencies) is freed. An evaluation still running finds the decision settled and records nothing.

Holding `deciders:CancelDecision` on the decision is what lets a caller cancel it, whatever kind of principal it is; the check carries `deciders:SourceType`, `deciders:Source` and `deciders:SourceNode`, as answering does, all empty on a decision opened through the API. A decision the engine opened for work that waits on it (it has a `source`) is settled only by that work: cancelling it is `409 DECISION_PRODUCER_OWNED`. A settled decision is `409 DECISION_NOT_PENDING`, and so is a `pending` one past `expires_at`, which settles `expired`.

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine cancel-decision --decision-id dec_… --reason 'Nothing waits on it any more.'
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data, error } = await naturaliEngine.deciders.cancelDecision({
  path: { decision_id: 'dec_…' },
  body: { reason: 'Nothing waits on it any more.' },
});
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST https://api.example.com/api/v1/decisions/dec_…/cancel \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{ "reason": "Nothing waits on it any more." }'
```

</TabItem>
</Tabs>

### Escalation

A decider answered by an agent or a tool may declare `escalation: { when, expires_in }`, versioned with its questions. `when` is a JSON Logic expression over the machine's `answers` and `answers_by_name`, validated when written; `expires_in` defaults to 86400 seconds, and `null` sets no deadline, so an escalated decision never expires. It is refused with a person answerer and on [`POST /api/v1/decisions`](/docs/api/deciders/create-inline-decision) (`400 VALIDATION_FAILED`).

```json
{
  "escalation": {
    "when": {
      ">": [{ "var": "answers_by_name.needs_human.probability" }, 0.5]
    },
    "expires_in": 86400
  }
}
```

Such a decider's decisions store their `input`. Once the machine answers:

| Outcome                                                        | Decision                                                                                              |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `when` does not hold                                           | `completed` with the machine's answers; `escalated_from` null                                         |
| `when` holds, or cannot be evaluated                           | `pending` for a person; `escalated_from` keeps the machine's `answers` (and the evaluation's `error`) |
| The machine fails, or is [interrupted](#interrupted-decisions) | `pending` for a person; `escalated_from.error` says why; no `decisions.failed` fires                  |

A `pending` decision has `answers` null and `expires_at` `escalation.expires_in` ahead, or null under `expires_in: null`; a person answers it as in [A person answers](#a-person-answers), and `escalated_from` stays. `wait: true` answers once the decision is settled or `pending`.

### Stored input

A decision a person may answer stores its `input`; the project's `trace_content_retention_days` sweep purges it past the window, pending decisions included. See [Projects](./projects.md).

### Inline questions

A judgment asked once, or composed by the caller, needs no decider: [`POST /api/v1/decisions`](/docs/api/deciders/create-inline-decision) takes the `questions` with the request, the `input`, an `answerer`, and optional `metadata`, `wait` and `expires_in`. It is the request of OpenAI's Decisions API with the answerer in place of `model`.

The answerer is held to the rules of a decider's ([Answerers](#answerers)), the questions to those of [Questions](#questions), and admission, `wait`, a person answerer and the tool contract are those of [Requesting a decision](#requesting-a-decision). A missing answerer is `400 VALIDATION_FAILED`; an agent or tool outside the project is `400 AGENT_NOT_FOUND` or `400 TOOL_NOT_FOUND`. An inline decision never escalates.

No version names the questions, so the decision stores them in `questions`, with `decider_id` and `decider_version` null. Filter a listing to `decider_id` to leave inline decisions out.

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine create-inline-decision \
  --project-id proj_… \
  --answerer '{ "type": "agent", "id": "agent_…" }' \
  --questions '[
    {
      "type": "predicate",
      "name": "visible_damage",
      "instructions": "Does the product have visible damage?"
    }
  ]' \
  --input '[
    {
      "role": "user",
      "content": [
        { "type": "input_text", "text": "Photo of the returned item." },
        { "type": "input_image", "image_url": "data:image/png;base64,iVBORw0KGgo…" }
      ]
    }
  ]' \
  --metadata '{ "return_id": "RMA-1042" }' \
  --wait true
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data, error } = await naturaliEngine.deciders.createInlineDecision({
  body: {
    project_id: 'proj_…',
    answerer: { type: 'agent', id: 'agent_…' },
    questions: [
      {
        type: 'predicate',
        name: 'visible_damage',
        instructions: 'Does the product have visible damage?',
      },
    ],
    input: [
      {
        role: 'user',
        content: [
          { type: 'input_text', text: 'Photo of the returned item.' },
          {
            type: 'input_image',
            image_url: 'data:image/png;base64,iVBORw0KGgo…',
          },
        ],
      },
    ],
    metadata: { return_id: 'RMA-1042' },
    wait: true,
  },
});
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST https://api.example.com/api/v1/decisions \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{
    "project_id": "proj_…",
    "answerer": { "type": "agent", "id": "agent_…" },
    "questions": [
      {
        "type": "predicate",
        "name": "visible_damage",
        "instructions": "Does the product have visible damage?"
      }
    ],
    "input": [
      {
        "role": "user",
        "content": [
          { "type": "input_text", "text": "Photo of the returned item." },
          { "type": "input_image", "image_url": "data:image/png;base64,iVBORw0KGgo…" }
        ]
      }
    ],
    "metadata": { "return_id": "RMA-1042" },
    "wait": true
  }'
```

</TabItem>
</Tabs>

The IAM action is `deciders:CreateInlineDecision`, on the `decision` resource type. Its agent runs as the caller, so the caller also needs `agents:CreateAgentGeneration` on it, else the decision fails `FORBIDDEN`.

### Interrupted decisions

A background decision waits on a queue any process reads, so one whose process stops before the machine is asked is evaluated again. Once the machine has been asked it is never asked twice, since each call is billed: an evaluation that stops then is settled `failed` with `DECISION_INTERRUPTED`, or, under its decider's [escalation](#escalation), handed to a person. Request a new decision to ask again.

An evaluation stays in the process that accepted it, and is settled the same way whenever that process stops, when the request waits for it (`wait: true`) or its agent or project is under [zero retention](./traces.md#zero-retention-mode), whose content is written nowhere. An evaluation still running after 15 minutes is settled as interrupted too.

### Metering

A decision's generation is metered like any other, with `source: decider`, so decision spend is separable in [usage](./usage.md) rollups; an inline decision is metered the same way. A tool-backed decision is a `tool_execution` event with the same `source`; it has no generation, so it admits no generation quota. Decision rows count toward the project's `record_gb_day`.

### Grading an eval

A [`decider` scorer](./evaluations.md#decider-scorers-decider) grades each item of an eval run with a decision, pinned to the decider version the run started under, so the questions production asks are the ones the eval measures. It grades the machine's answer and never escalates; a decider answered by a person is refused (`400 DECIDER_WAITS_ON_PERSON`). A [playbook](./playbooks.md) `decider` node refuses a decider that can leave a decision `pending`: a person answerer or an `escalation`.

### Events

| Event                 | When                                                               |
| --------------------- | ------------------------------------------------------------------ |
| `decisions.completed` | A decision settled with its answers, a machine's or a person's     |
| `decisions.failed`    | A decision settled without answers; the payload carries `error`    |
| `decisions.pending`   | A decision started waiting on a person: asked of one, or escalated |
| `decisions.expired`   | A pending decision passed `expires_at`, or its decider was deleted |
| `decisions.cancelled` | A caller cancelled the decision, or a pending decision's work stopped asking it ([Cancelled decisions](#cancelled-decisions)) |

Each carries the decision, inline or not; an [approval](#approvals)'s answer is `answers_by_name.approval`. See [Webhooks](./webhooks.md).

### Formations

A `decider` [formation](./formations.md) resource (`DeciderResourceProperties`) takes `name`, `description`, `policy_ids`, `answerer`, `questions` (the array of [Questions](#questions)) and `escalation`; `answerer.id` may be a `{ "ref": "ResourceName" }` to an `agent` or `tool` resource in the same template, and each `policy_ids` entry one to a `policy`. The questions and the escalation are validated as on [`POST /api/v1/deciders`](/docs/api/deciders/create-decider), and a template update that changes them archives a new version. Tearing a stack down deletes a decider before the agent or tool it names; a decider outside the stack still keeps that agent or tool, and the teardown is refused before anything is deleted.

```json
{
  "resources": {
    "Judge": {
      "type": "agent",
      "properties": { "ai_provider_id": "aip_…", "name": "triage-judge" }
    },
    "TriageGrant": {
      "type": "policy",
      "properties": {
        "document": {
          "statement": [
            {
              "effect": "Allow",
              "action": ["agents:CreateAgentGeneration"],
              "resource": ["srn:project/proj_V1StGXR8Z5jdHi6B"]
            }
          ]
        }
      }
    },
    "Triage": {
      "type": "decider",
      "properties": {
        "name": "support-triage",
        "policy_ids": [{ "ref": "TriageGrant" }],
        "answerer": { "type": "agent", "id": { "ref": "Judge" } },
        "questions": [
          {
            "type": "predicate",
            "name": "needs_human",
            "instructions": "Must a person read this before any automated reply?"
          }
        ]
      }
    }
  }
}
```

## Configuration

| Variable                          | Default | Description                                                |
| --------------------------------- | ------- | ---------------------------------------------------------- |
| `DECISIONS_SCHEDULER_INTERVAL_MS` | `5000` | How often a process looks for decisions past `expires_at`, and for interrupted ones |
| `DECISION_WORKER_INTERVAL_MS` | `1000` | How often a process looks for background decisions it was not told of |
| `DECISION_WORKER_DISABLED` | unset | `true` keeps this process from evaluating them. At least one process, the API or `worker.js`, must |

## Errors

| Code                          | Status | When                                                                          |
| ----------------------------- | ------ | ----------------------------------------------------------------------------- |
| `DECIDER_AGENT_NOT_TOOL_LESS` | 400    | The agent has a tool surface, on a decider write or a decision request        |
| `DECIDER_TOOL_NOT_CALLABLE`   | 400    | The tool needs an action it is not given, or pins `input` or `questions`      |
| `AGENT_NOT_FOUND`             | 400    | `answerer.id` names no agent in the project                                   |
| `TOOL_NOT_FOUND`              | 400    | `answerer.id` names no tool in the project                                    |
| `VALIDATION_FAILED`           | 400    | Invalid questions, `input`, `answerer`, `escalation`, `expires_in` or answers |
| `DECIDER_WAITS_ON_PERSON`     | 400    | An eval scorer or a playbook node names a decider that can wait on a person   |
| `DECISION_INVALID_EDIT`       | 400    | An approval's edited `arguments` are refused                                  |
| `ACTION_NOT_HELD`             | 403    | The writer may not start the decider's answerer                               |
| `DECIDER_HAS_DEPENDENTS`      | 409    | A delete names a decider a guardrail's `decider_id` names (`meta.guardrail_ids`) |
| `DECISION_SELF_ANSWER`        | 403    | The work a decision holds answers it                                          |
| `DECISION_NOT_PENDING`        | 409    | An answer to a decision that is not `pending`, `cancelled` included, or a cancel of one already settled |
| `DECISION_PRODUCER_OWNED`     | 409    | A cancel of a decision the engine opened for its work (it has a `source`)     |
| `DECISION_NOT_ASKABLE`        | 409    | An ask of a decision no direct chat of an active channel proposed             |
| `DECISION_EXPIRED`            | 409    | An answer to a decision past `expires_at`                                     |
| `NAME_CONFLICT`               | 409    | Another decider in the project has the name                                   |
| `VERSION_CONFLICT`            | 409    | `expected_version` is stale                                                   |
| `PROJECT_PAUSED`              | 409    | The project is paused                                                         |
| `QUOTA_EXCEEDED`              | 429    | A generation quota is exhausted                                               |
| `DECISION_INTERRUPTED`        | —      | Recorded on a decision whose evaluation stopped before it settled             |
| `DECISION_ANSWER_INVALID`     | —      | Recorded on a decision whose tool answered outside the contract               |
