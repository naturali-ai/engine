/**
 * The path this server serves its REST API under. Every module that mounts,
 * matches, strips or builds a REST path reads it
 * (`tests/harness/servedRoutePrefix.test.mjs`). It imports nothing, so the
 * server-independent `naturaliEngineToolsDerivation.ts` may read it.
 */
export const SERVED_ROUTE_PREFIX = '/api/v1';
