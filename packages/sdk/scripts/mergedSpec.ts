import * as path from 'node:path';
import * as url from 'node:url';

import { mergeOpenApiSpecs } from '@ttoss/openapi-codegen';

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));

const SPECS_DIR = path.resolve(__dirname, '../../server/src/rest/openapi/v1');

/**
 * The prefix every REST operation shares. `oauth.yaml` also describes the
 * OAuth 2.1 protocol endpoints, which are mounted at the root with paths the
 * RFCs fix; they belong in the published description so a client can find the
 * flow, but not in a generated client. `/authorize` is a browser redirect with
 * no body to return, and `/token` takes a form-encoded body this codegen would
 * emit as JSON — a generated function for either would be broken rather than
 * merely unused. The server applies the same rule to its MCP tool surface
 * (`REST_PATH_PREFIX` in `src/lib/naturaliEngineTools.ts`).
 */
export const REST_PATH_PREFIX = '/api/v1/';

/** The v1 spec the SDK generates from: every spec file, REST paths only. */
export const mergedRestSpec = () => {
  const merged = mergeOpenApiSpecs({
    specsDir: SPECS_DIR,
    info: {
      title: 'naturali engine API',
      version: '1.0.0',
      description: 'naturali engine unified API',
    },
  });

  const restPaths = Object.fromEntries(
    Object.entries(merged.paths ?? {}).filter(([specPath]) => {
      return specPath.startsWith(REST_PATH_PREFIX);
    })
  );

  return {
    spec: { ...merged, paths: restPaths },
    skipped:
      Object.keys(merged.paths ?? {}).length - Object.keys(restPaths).length,
  };
};
