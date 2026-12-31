import createDebug from 'debug';

import type { Context } from '../Context';
import { DomainError } from '../errors';
import {
  type DeclaredQueryParam,
  getDeclaredQueryParams,
  isPublicOperation,
  matchOpenApiPath,
} from '../lib/openapiSpec';
import { readObjectBody, validateRequestBody } from '../lib/requestValidation';
import { SERVED_ROUTE_PREFIX } from '../lib/servedRoutePrefix';

const log = createDebug('naturali-engine:strictFields');

type Next = () => Promise<void>;

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH']);

/**
 * Routes that must stay lenient even though they have a property-based request
 * schema: their fields are not checked, but the body is still an object.
 * Keyed by `<METHOD> <OpenAPI path template>`.
 *
 * These are the intentional exclusions from the strict-field-validation PRD:
 * LLM passthrough endpoints that legitimately accept extra sampling params,
 * open input endpoints, and the accept-and-ignore file create endpoints (a
 * documented security behavior). An operation declaring `security: []` is
 * never one. Everything else with a property schema is validated
 * automatically; routes with no
 * property-based body schema (no body, or an open `additionalProperties` map
 * such as a tags endpoint) no-op on their own via the spec resolver.
 */
export const STRICT_FIELDS_OPT_OUT: ReadonlySet<string> = new Set([
  // LLM completion passthrough — accept temperature, top_p, … beyond the spec.
  `POST ${SERVED_ROUTE_PREFIX}/chat/completions`,
  // Open / passthrough input.
  `POST ${SERVED_ROUTE_PREFIX}/embeddings`,
  // POST /files accepts-and-ignores client storage fields as a documented
  // robustness behavior. The multipart upload routes carry no JSON schema, so
  // the resolver skips them on its own.
  `POST ${SERVED_ROUTE_PREFIX}/files`,
]);

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
};

/**
 * A parameter its schema does not type as an array takes one value: Koa hands
 * a repeated one to the handler as an array, which a filter would drop.
 */
const refuseRepeatedSingleValues = (args: {
  query: Context['query'];
  declared: ReadonlyMap<string, DeclaredQueryParam>;
}): void => {
  for (const [name, value] of Object.entries(args.query)) {
    if (!Array.isArray(value) || args.declared.get(name)?.repeatable) continue;
    throw new DomainError(
      'VALIDATION_FAILED',
      `\`${name}\` takes one value — received ${value.length}`,
      { parameter: name }
    );
  }
};

/**
 * Rejects query parameters the route's spec does not declare, and a repeated
 * one its schema does not type as an array.
 *
 * Every documented `/api/v1` route, not an allowlist: the accepted names are
 * the operation's own `parameters`, so the check cannot drift from the contract
 * the SDK, CLI and MCP surface are generated from, and a route is strict the
 * moment it is documented. Ignoring an unknown parameter is not a missing
 * answer but a wrong one — a dropped `?model=` hands back a project-wide usage
 * total under the caller's belief that it is one model's — and a
 * `?limitt=5` that silently pages by 20 is the same failure in miniature.
 *
 * A path no operation documents (`/openapi.json`, the OAuth consent pages) is
 * left alone, the rule the body half already applies. `tests/unit/tests/lib/
 * queryParamContract.test.ts` pins that no handler reads a parameter its spec
 * omits, so strictness can never make a working parameter unreachable.
 */
const validateQueryParams = (ctx: Context): void => {
  if (!ctx.authUser) return;
  if (!ctx.path.startsWith(SERVED_ROUTE_PREFIX)) return;

  const template = matchOpenApiPath({ path: ctx.path });
  if (!template) return;

  const declared = getDeclaredQueryParams({
    method: ctx.method,
    path: template,
  });
  if (!declared) return;

  const unknown = Object.keys(ctx.query).filter((name) => {
    return !declared.has(name);
  });
  if (unknown.length === 0) {
    refuseRepeatedSingleValues({ query: ctx.query, declared });
    return;
  }

  log('unknown query params: %s %s %o', ctx.method, ctx.path, unknown);
  const accepted = [...declared.keys()].sort();
  throw new DomainError(
    'VALIDATION_FAILED',
    `Unknown query parameter(s): ${unknown.sort().join(', ')}. ${
      accepted.length > 0
        ? `Accepted: ${accepted.join(', ')}.`
        : 'This route takes no query parameters.'
    }`,
    {
      unknown_query_parameters: unknown,
      accepted_query_parameters: accepted,
    }
  );
};

/**
 * What the request body is held to: the route template's schema, only the
 * object shape on an opt-out route, or nothing.
 */
type BodyCheck = { template: string; fields: boolean } | null;

const bodyCheckOf = (ctx: Context): BodyCheck => {
  if (
    !MUTATING_METHODS.has(ctx.method) ||
    !ctx.path.startsWith(SERVED_ROUTE_PREFIX)
  ) {
    return null;
  }
  const template = matchOpenApiPath({ path: ctx.path });
  if (!template) return null;
  if (isPublicOperation({ method: ctx.method, path: template })) {
    return { template, fields: true };
  }
  const body: unknown = ctx.request?.body;
  if (!ctx.authUser || !(isPlainObject(body) || Array.isArray(body))) {
    return null;
  }
  if (STRICT_FIELDS_OPT_OUT.has(`${ctx.method} ${template}`)) {
    log('skip fields of opt-out: %s %s', ctx.method, template);
    return { template, fields: false };
  }
  return { template, fields: true };
};

/**
 * Validates request bodies against the route's OpenAPI request schema, and
 * every query string against the parameters its operation declares — both
 * derived from the spec, the single source of truth for the REST contract, SDK,
 * CLI, and MCP surface — so an allowlist can never drift from the schema. Rejects
 * a body the request schema refuses, at any depth, with `VALIDATION_FAILED`
 * (400); see `validateRequestBody`.
 *
 * Runs after `authMiddleware`, so `ctx.authUser` is resolved. The body is
 * compared exactly as the client sent it — snake_case, the wire contract, with
 * no key rewriting anywhere in between. Validation is skipped for
 * unauthenticated requests, leaving the `401` to the route handler (so a
 * validation error never preempts the auth error or leaks the schema pre-auth),
 * except on an operation declaring `security: []`, which has no `401` to
 * preempt: there every body, whatever its shape, is validated.
 */
export const strictFieldsMiddleware = async (ctx: Context, next: Next) => {
  validateQueryParams(ctx);

  const check = bodyCheckOf(ctx);
  if (check?.fields) {
    validateRequestBody({
      method: ctx.method,
      path: check.template,
      body: ctx.request?.body,
    });
  } else if (check) {
    readObjectBody(ctx.request?.body);
  }

  await next();
};
