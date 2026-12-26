---
paths:
  - "packages/website/docs/tutorials/**"
---

# Tutorials

Validate every tutorial end-to-end against a live dev server via the CLI
(which exercises the SDK and REST) before publishing.

## Authoring

- One Docusaurus file per tutorial in `packages/website/docs/tutorials/`, with
  `sidebar_position`.
- Every code block: `<Tabs groupId="client">` with `CLI` (default), `SDK`,
  `curl`.
- Prerequisites link to [Quick Start](/docs/getting-started),
  [Key Concepts](/docs/getting-started/concepts),
  [Configuration](/docs/self-hosting/configuration) and any third-party tooling;
  no install or bootstrap steps (`packages/server/.env.example` defines the admin).
- Env block: `export NATURALI_ENGINE_BASE_URL=http://localhost:5047` for CLI and curl;
  `new NaturaliEngineClient({ baseUrl: 'http://localhost:5047', token })` for the SDK.
  Never append `/api/v1`; never `NATURALI_ENGINE_URL`.
- Numbered `## Step N`; sub-steps `### 3a` only for variants.
- Prose between blocks follows `website.md` **Prose**: one or two sentences
  saying what the step does, linking its doc; comment on output only for fields
  the next step reads.
- Every step links at least one doc (`/docs/modules/<module>`, a subsection
  anchor, or a third-party doc). Link a concept once, where it is introduced.
- The Ollama chat model is `qwen2.5:0.5b`, the only one the model
  backends of `e2e-tests.md` serve. A step creating a local Ollama provider
  points to
  [Connect Third-Party LLMs](/docs/tutorials/connect-third-party-llms).

## Read the spec first

- `packages/server/src/rest/openapi/v1/<resource>.yaml` decides field names
  (snake_case bodies), verbs, required fields.
- IAM action strings match the handler's `action:` in
  `packages/server/src/rest/v1/<resource>.ts`.
- CLI flags are kebab-case of spec names (`project_id` → `--project-id`);
  confirm in `packages/cli/src/generated/routes.ts`.
- SDK: `naturaliEngine.<module>.<operation>({ path, body })`, snake_case
  fields.

## Shell quoting (the runner replays CLI blocks)

- JSON arguments are single-quoted: `--document '{"statement":[...]}'`.
- Interpolate with `'"$VAR"'`: `--policy-ids '["'"$POLICY_ID"'"]'`.

## SRN format

- `srn:project/<project_id>/<type>/<id>`, singular type (`document`, not
  `documents`), or a path, `srn:project/<project_id>/path/notes/public/*`;
  grammar in `packages/server/src/lib/srn.ts`.
- In CLI JSON: `"srn:project/'"$PROJECT_ID"'/path/notes/public/*"`.
- Always include `resource` in project-scoped examples; omitting it means
  `["*"]` outside a project policy.

## Validation

```bash
# packages/server
pnpm run db-dev:start && pnpm run dev      # until /health → {"status":"ok"}; admin / Admin1234!
export NATURALI_ENGINE_BASE_URL=http://localhost:5047
ADMIN_TOKEN=$(naturali-engine login-user --username admin --password Admin1234! | jq -r '.token')
export NATURALI_ENGINE_TOKEN=$ADMIN_TOKEN
# run every CLI snippet top to bottom in one shell

TUTORIAL_ID=<name> bash tests/compose-test.sh tests/docker-compose.tutorials.yml tutorials \
  2>&1 | tee /tmp/tutorial_run.log | tail -60

cd packages/website && pnpm run build      # no warnings or errors
```

Local rendered docs: `packages/website/build/docs/` after the build; index in
`packages/website/build/llms.txt` (drop the `https://naturali.ai/engine/` prefix).

On a failing command (a spec, handler, SDK or CLI bug): fix the source (rebuild
the CLI with `pnpm turbo run build --filter @naturali/engine-cli`), add a regression test
(`tests/unit/tests/rest/permissionsFlow.test.ts` or the module file), then
update the tutorial.
