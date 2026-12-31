import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';

/**
 * The path the server serves its REST API under is one constant,
 * `SERVED_ROUTE_PREFIX` in `lib/servedRoutePrefix.ts`; every module that
 * mounts, matches, strips or builds it reads that constant. Comments, such as
 * the `@openapi` annotations, may name a route in full.
 */

const serverSrc = fileURLToPath(
  new URL('../../packages/server/src', import.meta.url)
);

const PREFIX_MODULE = 'lib/servedRoutePrefix.ts';

const PREFIX_LITERAL = /\/api\/v1(?![\w.-])/g;

const sourceFiles = (dir) => {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(ts|mts|cts|js|mjs)$/.test(entry.name) ? [full] : [];
  });
};

const read = (relative) => {
  return fs.readFileSync(path.join(serverSrc, relative), 'utf8');
};

/** `file:line` of each `/api/v1` written in code outside the prefix module. */
const prefixLiterals = () => {
  return sourceFiles(serverSrc).flatMap((file) => {
    const relative = path.relative(serverSrc, file);
    if (relative === PREFIX_MODULE) return [];
    const code = stripComments(fs.readFileSync(file, 'utf8'));
    return [...code.matchAll(PREFIX_LITERAL)].map((match) => {
      const line = code.slice(0, match.index).split('\n').length;
      return `${relative}:${line}`;
    });
  });
};

describe('the served route prefix', () => {
  test('is defined once, in its module', () => {
    assert.match(
      read(PREFIX_MODULE),
      /export const SERVED_ROUTE_PREFIX = '\/api\/v1';/
    );
  });

  test('is never written out in code elsewhere in packages/server/src', () => {
    assert.deepEqual(prefixLiterals(), []);
  });

  test('is read by every module that mounts, strips or builds it', () => {
    const readers = [
      'rest/router.ts',
      'errors/hintRoutes.ts',
      'errors/hintExport.ts',
      'lib/naturaliEngineToolsDerivation.ts',
      'lib/openapiSpec.ts',
    ];
    const missing = readers.filter((file) => {
      return !/import \{[^}]*\b(SERVED_ROUTE_PREFIX|REST_PATH_PREFIX)\b[^}]*\} from '[./]+(lib\/)?servedRoutePrefix'/.test(
        read(file)
      );
    });
    assert.deepEqual(missing, []);
  });
});
