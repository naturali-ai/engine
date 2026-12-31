import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';

/**
 * The SDK generator, the CLI generator and the app read the REST prefix from
 * `packages/server/src/lib/servedRoutePrefix.ts`, the one definition the server
 * mounts under. Comments may name a route in full; generated code and tests may
 * not be read for this.
 */

const packagesDir = fileURLToPath(new URL('../../packages', import.meta.url));

const CLIENT_CODE_DIRS = [
  'sdk/src',
  'sdk/scripts',
  'cli/src',
  'cli/scripts',
  'app/src',
];

const PREFIX_LITERAL = /\/api\/v1(?![\w.-])/g;

const sourceFiles = (dir) => {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === 'generated' ? [] : sourceFiles(full);
    }
    return /\.(ts|tsx|mts|cts|js|mjs)$/.test(entry.name) ? [full] : [];
  });
};

const read = (relative) => {
  return fs.readFileSync(path.join(packagesDir, relative), 'utf8');
};

/** `package/file:line` of each `/api/v1` written in their code. */
const prefixLiterals = () => {
  const files = CLIENT_CODE_DIRS.flatMap((dir) => {
    return sourceFiles(path.join(packagesDir, dir));
  });
  return files.flatMap((file) => {
    const code = stripComments(fs.readFileSync(file, 'utf8'));
    return [...code.matchAll(PREFIX_LITERAL)].map((match) => {
      const line = code.slice(0, match.index).split('\n').length;
      return `${path.relative(packagesDir, file)}:${line}`;
    });
  });
};

describe('the REST prefix in the SDK, CLI and app', () => {
  test('is never written out in their code', () => {
    assert.deepEqual(prefixLiterals(), []);
  });

  test('is read from the server definition by each filter on the specs', () => {
    const readers = [
      'sdk/scripts/mergedSpec.ts',
      'cli/scripts/generate.ts',
      'app/src/engine/specUtils.ts',
    ];
    const missing = readers.filter((file) => {
      return !/import \{[^}]*\bREST_PATH_PREFIX\b[^}]*\} from '(\.\.\/)+server\/src\/lib\/servedRoutePrefix(\.ts)?'/.test(
        read(file)
      );
    });
    assert.deepEqual(missing, []);
  });

  test('is derived from the served route prefix', () => {
    assert.match(
      read('server/src/lib/servedRoutePrefix.ts'),
      /export const REST_PATH_PREFIX = `\$\{SERVED_ROUTE_PREFIX\}\/`;/
    );
  });
});
