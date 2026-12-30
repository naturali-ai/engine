---
paths:
  - "packages/server/**"
---

# Error Handling

## DomainError

Throw `DomainError` for every business-logic error; never return error
strings or `null`.

```ts
import { DomainError } from '../errors';

throw new DomainError('NAME_CONFLICT', `Formation '${name}' already exists.`, { name });
```

- Codes are defined only in `ERROR_CODES` (`packages/server/src/errors/codes.ts`).
- A refusal another party decided (admission) passes `relayed: { code,
  httpStatus, hint? }`: the response, its `docs_url` and a stored error carry
  that code (`wireCode`); `code` still picks the hint when `relayed` has none.
- A `404` is `notFound({ noun, id, code? })` (`errors/notFound.ts`), the same
  text whether the id names nothing or something the caller may not see;
  `tests/harness/notFoundChokepoint.test.mjs`.
- "Referenced entity not found" codes (e.g. `AGENT_NOT_FOUND`) are **400**
  (bad request field), not 404 (missing top-level resource).

## `find*` vs `get*`

`findFoo(): Foo | null` returns null; `getFoo(): Foo` throws. Use `get*` in
route handlers.

## Response shape

`middleware/errorLogger.ts` sets every error response through `errorBody`
(`src/errors/errorBody.ts`): `{ error: { code, message, hint, docs_url, meta? } }`,
without `hint` when `NATURALI_ENGINE_OMIT_ERROR_HINTS` is on and without `docs_url` when
`NATURALI_ENGINE_OMIT_ERROR_DOCS_URL` is on:

| Error | Status | `code` |
|---|---|---|
| `DomainError` | `httpStatus` | its code |
| exposed Koa error | its status | `REQUEST_REJECTED` |
| Sequelize connection error (`normalizeError`) | 503 | `DATABASE_UNAVAILABLE`, `Retry-After: 1` |
| anything else | 500 | `INTERNAL_ERROR`, message `Internal Server Error` (raw message never forwarded) |

- Never write `hint` or `docs_url` outside `errorBody`, which resolves them
  from the code (`resolutionFor` / `docsUrlFor`, `src/errors/resolutions.ts`);
  `tests/harness/errorHintChokepoint.test.mjs`.
- Add an `ERROR_RESOLUTIONS` entry when "what to do" is more specific than the
  status class; a `403` code always takes one, since the class hint names a
  policy (`lib/errorResolutions.test.ts`). Name a route as a token, `{{PATCH /agents/{agent_id}}}`
  (`errors/hintRoutes.ts`), never a literal `/api/v1/` path; then run
  `pnpm --filter @naturali/engine-server generate-error-hints`.
- Tests read `response.body.error.code`, never `toContain` on `error`.
- The CLI spreads the SDK's `result.error` (the raw body) into its output;
  never wrap it in another `error` key.

## Recorded failures

A resource or event that records a failure carries `StoredError`
(`lib/storedError.ts`; spec `errors.yaml#/components/schemas/StoredError`),
never a string: `toStoredError` (unexpected → `INTERNAL_ERROR`) or
`toStoredErrorKeepingMessage` (unexpected → the site's own code, message kept).
Every spec property named `error` / `*_error` refs it
(`lib/openapiFailureReasons.test.ts`).

A refused definition throws through `throwValidationProblems`
(`lib/validationProblems.ts`): `meta.problems` (`[{ code, path, message }]`,
UPPER_SNAKE codes), plus `warnings` where a module has them
(`rest/validationProblemsContract.test.ts`).

## Auth/scope preamble

Every guard in `src/rest/v1/helpers.ts` throws; call one as a bare statement:

| Helper | Use | Throws |
|---|---|---|
| `requireAuth(ctx)` | no project to resolve; TS assertion, narrows `ctx.authUser` (never `ctx.authUser!`) | `UNAUTHORIZED` |
| `resolveReadProjectIds({ ctx, action, resourceType, projectPublicId? })` | `Get`/`List`/`Search`/`Export` only; empty scope → empty result | `UNAUTHORIZED` · `API_KEY_PROJECT_SCOPE` · `FORBIDDEN` |
| `resolveListScope({ ctx, action, resourceType, projectSelector, owner })` (`listScope.ts`) | every list route; reads `?project_id` itself; `owner` states whose items (`permissions.md` § A request serving an actor); empty scope → empty result (`tests/harness/listScopeChokepoint.test.mjs`) | same + `VALIDATION_FAILED` |
| `requireProjectAccess({ … })` | loads one resource; empty scope → `403` | same + `FORBIDDEN` |
| `resolveWriteProjectId({ … })` | create/write needing one project | same + `VALIDATION_FAILED` |
| `requireAdmin(ctx, action, resource, call?)` | non-IAM role gate; `resource` is the top-level name acted on (`topLevelSrn`) or `null`; `call` says what makes this call admin-only when others of `action` are not (`'on a global policy'`) | `UNAUTHORIZED` · `ADMIN_CREDENTIAL_REQUIRED` |
| `requireOwnerOrAdmin(ctx, { ownerPublicId, action, call })` | own-resource-or-admin; `call` says what makes another's admin-only | `UNAUTHORIZED` · `ADMIN_CREDENTIAL_REQUIRED` |

Never call `ctx.authUser.resolveProjectIds` from a route. Never use the read
helper on a write route.

Static checks: `rest/errorShapeContract.test.ts` (manual error bodies, inline
`!ctx.authUser`, direct `resolveProjectIds`), `rest/adminGateContract.test.ts`
(hand-rolled admin gate, admin gate answering `callerDenied`),
`rest/wireKeyContract.test.ts`, `rest/readScopeHelperContract.test.ts` (read
helper on a non-read action).

## Route handler rules

- No try/catch to set `ctx.status`; let `DomainError` propagate. try/catch only
  for cleanup, then re-throw.
- Never `ctx.body = { error: … }`.

```ts
const projectIds = await resolveReadProjectIds({ ctx, action: 'agents:GetAgent', resourceType: 'agent' });
ctx.body = await getAgent({ projectIds, id: ctx.params.agent_id });
```
