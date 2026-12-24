import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const srcDir = path.join(repoRoot, 'packages/server/src');

const CHOKEPOINT = 'lib/formationsDeployClaim.ts';

/** A write of the status a running update holds. */
const UPDATING_WRITE = /status:\s*'updating'/;

const tsFiles = (dir) => {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return tsFiles(full);
    return entry.name.endsWith('.ts') ? [full] : [];
  });
};

/**
 * A deploy that sets `updating` itself skips the in-flight check, so a second
 * apply on one formation would deploy over the first.
 */
describe('formation deploy claim', () => {
  test(`${CHOKEPOINT} writes the updating status`, () => {
    const code = stripComments(
      fs.readFileSync(path.join(srcDir, CHOKEPOINT), 'utf-8')
    );
    assert.match(code, UPDATING_WRITE);
  });

  test(`only ${CHOKEPOINT} moves a formation to updating`, () => {
    const hits = tsFiles(srcDir)
      .map((file) => {
        return path.relative(srcDir, file);
      })
      .filter((file) => {
        return file !== CHOKEPOINT;
      })
      .filter((file) => {
        return UPDATING_WRITE.test(
          stripComments(fs.readFileSync(path.join(srcDir, file), 'utf-8'))
        );
      });
    assert.deepEqual(hits, []);
  });
});
