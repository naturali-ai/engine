---
paths:
  - "packages/server/**"
---

# Server

Package docs: https://ttoss.dev/docs/modules/packages/http-server/ and
https://ttoss.dev/docs/modules/packages/http-server-mcp/.

## Layout

- `src/lib/<resource>.ts` — all business logic and DB access. Functions return
  plain, explicitly mapped objects, never model instances. `publicId` is
  exposed as `id`; the DB `id` never appears in a response, spec or MCP output.
  Route params that name a resource are always `publicId` values.
- A file or document saved on the caller's behalf goes under
  `/.system/<module>/` through `systemPath` (`lib/filePaths.ts`), never a
  caller path; every caller-supplied path goes through `assertCallerPath`.
- `src/rest/v1/<resource>.ts` — handlers: parse, call lib, set status/body. No
  DB calls.
- `src/app.ts` is app setup only.

## Paths

Every segment is a kebab-case literal or a `{snake_case}` parameter; never a
`:verb` suffix (`tests/harness/pathConvention.test.mjs`).

| Case | Form | Example |
|---|---|---|
| Read derived from a collection | noun under it | `GET /tasks/graph` |
| Action on a resource | verb under it | `POST /decisions/{decision_id}/cancel` |
| Resource with its own id | hyphenated top-level segment | `GET /trigger-firings/{firing_id}` |

Register a literal before the parameter route it shares a prefix with
(`/tasks/graph` before `/tasks/:task_id`), and test that it is not read as an id.
