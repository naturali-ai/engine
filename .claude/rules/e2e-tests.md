---
paths:
  - "tests/**"
  - ".github/workflows/**"
  - "packages/website/docs/tutorials/**"
---

# Smoke and Tutorials Tests

Server unit tests: `tests.md`.

## Smoke tests (`tests/smoke-tests.sh`)

- `pnpm run -w smoke-tests`; POSIX `sh` (`[ ]`, not `[[ ]]`); `set -e`.
- Every operation goes through `$NATURALI_ENGINE_CLI`; `curl` only for what is
  no CLI command (`/mcp`, `/.well-known/*`, `/app`) and for asserting a raw HTTP
  status. Missing CLI support → add it to the CLI first.
- Cover only what tutorials do not: a module no tutorial reaches, and what only
  the full stack shows (MCP tools over HTTP, SSE streaming, model-route
  failover, idempotent retries, prompt caching). A step a tutorial already
  runs belongs to the tutorial; a new module gets a tutorial, else a smoke
  step.
- `tests/docker-compose.smoke.yml` carries every env var the server needs
  (`SECRETS_ENCRYPTION_KEY` = 64 hex chars, fixed test value); add new ones
  with the feature.
- Project keys need the caller added via `POST /projects/:id/members` first.
- LLM steps: assert structure/status only, poll `running` with a bounded
  loop, wrap stallable flows in a timeout; `requires_action` flow submits a
  synthetic result to `tool-outputs` then asserts `completed`.
- The job is not sharded. To speed it up, in order: cut CLI invocations, cut
  fixed overhead, bound or reduce generations.
- A step whose result the model decides forces the call (`tool_choice`,
  `step_rules`) and fails hard; never downgrade it to a warning. A check on what
  a real model would write is conditional on `$MODEL_BACKEND`.

## Model backend

The stacks differ only in the service `model-backend`
(`OLLAMA_BASE_URL: http://model-backend:11434`):

| `MODEL_BACKEND` | Runs | Used by |
|---|---|---|
| `stub` (default) | `tests/mocks/modelStub.mjs`, deterministic | pull requests, merge queue |
| `ollama` | real Ollama behind `tests/mocks/ollamaToolChoiceProxy.mjs`, layered by `tests/docker-compose.ollama.yml` | `nightly.yml` |

```bash
pnpm run smoke-tests                          # on the stub
MODEL_BACKEND=ollama pnpm run smoke-tests     # on real Ollama
MODEL_BACKEND=ollama TUTORIAL_ID=client-tools pnpm run tutorials-tests
```

- Every step passes on both backends: a tutorial documents the product with a
  real model, and never names the stub.
- `.github/workflows/nightly.yml` runs the same suites and shards as `pr.yml`
  (`tests/harness/modelBackend.test.mjs`). Change both together.
- Compare timings on Ollama only between runs on the same CPU backend (logged:
  `libggml-cpu-icelake`, `libggml-cpu-haswell`; Haswell is slower).

## Images

A test job pulls the images of `.github/testImages.json` from the project's
mirror on GHCR, by digest; a local run pulls their tags from Docker Hub. To
change one, change its tag where it runs and its tag and digest there
(`tests/harness/testImageSource.test.mjs`); the merge fills the mirror.

## Tutorials tests

```bash
pnpm run tutorials-tests                           # every tutorial
TUTORIAL_ID=permissions pnpm run tutorials-tests   # one tutorial
TUTORIAL_SHARD=1/2 pnpm run tutorials-tests        # CI shard 1 of 2
docker compose -f tests/docker-compose.tutorials.yml down --volumes
```

`tests/run-tutorials.sh` runs every `*.md` not in `tests/.tutorialsignore`
through `tests/tutorials-tests.sh`, which runs its `<TabItem value="cli">` bash
blocks in one shell (`eval`; trusted files only). An annotation change needs a
test in `tests/harness/` first.

A pull request starts the job on any file the run reads, the pages included
(`tests/harness/tutorialsTriggers.test.mjs`); other Markdown does not.

A step fails on every error its calls answer, whatever a pipe, a `$(…)` or a
`jq` filter drops: an HTTP error, and in a `2xx` body a tool result that is an
error, a resource with `status: failed` or a run with `errored_count` above `0`.
A page that shows an error annotates the step; fix the page or the server
otherwise (`tests/harness/tutorialsStepErrors.test.mjs`).

- A stated output is asserted in its step, or marked
  `{/* model-written: <reason> */}` above its fence
  (`tests/harness/tutorialStatedOutputs.test.mjs`).
- A page's SDK tabs typecheck against the SDK as one module, in page order
  (`tests/harness/tutorialSdkTabs.test.mjs`).

Put annotations on their own line immediately **before** the command (inline or
after is wrong; an unknown annotation or one with no command fails the run):

| Annotation | Meaning |
|---|---|
| `# → 403` | must answer that HTTP status, in the response or a tool result |
| `# → expect-fail` | must fail; only for a failure with no HTTP status |
| `# → ignore` | ignore the failure |
| `# → retry N` | retry until 0, up to N, 1s apart (~N × 1.3s wall clock) |

- Use `retry` only for slow-to-converge steps (webhook delivery, queued jobs,
  ingestion); budget ~3× the slowest observed run.
- Never use it to paper over a model's choice: make the step deterministic or
  add the tutorial to `.tutorialsignore` with a reason.

### The stub

`tests/mocks/modelStubRules.mjs` answers by the first rule that matches, and
logs it with every request (`docker compose -f <stack> logs model-backend`):

| Rule | When | Answer |
|---|---|---|
| `forced-tool` | `tool_choice` names a tool, or is `required` | that call; `400` when the tool is not offered |
| `asked-tool` | the user names an offered tool, its action or the action's verb, or the instructions name it, and no tool result follows the user turn | that call; a question never calls a writing tool only the instructions name |
| `facts` | "JSON array of strings" | the statements of the transcript's `user:` lines, under the one property an object `response_format` requires |
| `schema` | `response_format` asks for JSON | a value of the schema, read from the prompt |
| `json-template` | "JSON … `{"key": …}`" | the template, filled |
| `tool-result` | the last message is a tool result | the result, quoted |
| `exact-reply` | "Reply with exactly: X", "Repeat the user's last message exactly" | X |
| `echo` | anything else | the user's message, quoted |

- Never key a rule on a tutorial, an agent or a fixture: put what the step needs
  in its prompt, or add a general rule with its test in `tests/harness/`.
- It fails closed: an unknown path, model, field or schema keyword is a `4xx` or
  `501` naming it. Implement the capability; never answer a made-up `200`.
- Embeddings are `featureHashEmbedding.ts` of the retrieval eval: similarity is
  shared words, so no step may assert a paraphrase match.

### Real Ollama

The shim implements `tool_choice` (Ollama drops it) for the tools in
`TOOL_CHOICE_TOOLS` of `tests/docker-compose.ollama.yml` and forwards everything
else verbatim. A forced allowlisted tool absent from `tools` is answered `400`.

- List every tool a step forces, unless its assertion is about the arguments
  the model chooses.
- An agent offered a tool, as `tests/harness/agentToolChoicePinned.test.mjs`
  detects it, pins `tool_choice` (agent-level or in `step_rules`) or is in its
  `FREE_TOOL_CHOICE` with a reason: Ollama writes a call it is offered as text.
- A provider pinning `base_url` bypasses `OLLAMA_BASE_URL`; `smoke-tests.sh`
  routes providers through `$OLLAMA_URL`.
- On nondeterminism, implement the missing capability at the provider boundary;
  never weaken an assertion or retry.
- Keep Ollama at one slot per model: `OLLAMA_NUM_PARALLEL` does not raise
  throughput on CPU runners, and with four slots a queued request outlasts
  undici's 300 s headers timeout (`fetch failed`).

Local: `NATURALI_ENGINE_BASE_URL=http://localhost:5047 ./tests/tutorials-tests.sh
packages/website/docs/tutorials/permissions.md` (`VERBOSE=1` for detail);
needs `naturali-engine`, `curl`, `jq`.
