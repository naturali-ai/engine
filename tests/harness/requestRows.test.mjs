import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const srcDir = path.join(repoRoot, 'packages/server/src');

const code = (file) => {
  return stripComments(fs.readFileSync(path.join(srcDir, file), 'utf-8'));
};

/** Where a request resolves its credential, authority and attribution. */
const authorizationPath = [
  ...fs
    .readdirSync(path.join(srcDir, 'middleware'))
    .filter((entry) => {
      return entry.endsWith('.ts');
    })
    .map((entry) => {
      return `middleware/${entry}`;
    }),
  'lib/organizationAuthority.ts',
  'lib/attachedPolicies.ts',
];

/**
 * A request reads a project and its organization once: every check, cap,
 * link and attribution asks `findRequestProject` (`lib/requestRows.ts`), so a
 * new site cannot read the row the request already holds again.
 */
describe('request rows', () => {
  test('the authorization path reads a project by public id only through findRequestProject', () => {
    const offenders = authorizationPath.filter((file) => {
      return /\bProject\.find(One|All)\(\s*\{\s*where:\s*\{\s*publicId\b/.test(
        code(file)
      );
    });
    assert.deepEqual(offenders, []);
  });

  test("the authorization path reads a project's organization only through requestRows", () => {
    const offenders = authorizationPath.filter((file) => {
      return /\bProject\.find(One|All)\([\s\S]*?as:\s*'organization'/.test(
        code(file)
      );
    });
    assert.deepEqual(offenders, []);
  });

  test('the auth middleware runs every request in a row store', () => {
    assert.match(code('middleware/auth.ts'), /\brunWithRequestRows\(/);
  });
});
