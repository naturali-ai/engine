/**
 * The path this server serves its REST API under. Every module that mounts,
 * matches, strips or builds a REST path reads it
 * (`tests/harness/servedRoutePrefix.test.mjs`), and so do the SDK, CLI and app
 * (`tests/harness/restPathPrefixClients.test.mjs`). It imports nothing, so any
 * package may read it.
 */
export const SERVED_ROUTE_PREFIX = '/api/v1';

/**
 * The prefix every REST operation in the specs shares. The specs also describe
 * the OAuth 2.1 protocol endpoints mounted at the root, whose paths the RFCs
 * fix: described for discovery, never wrapped by a generated client, a CLI
 * command, a console module or an MCP tool.
 */
export const REST_PATH_PREFIX = `${SERVED_ROUTE_PREFIX}/`;
