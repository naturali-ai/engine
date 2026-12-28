import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const srcDir = path.join(repoRoot, 'packages/server/src');

const CHOKEPOINT = 'lib/formationsDeployClaim.ts';

/** A write of the status a running update or delete holds. */
const CLAIMED_WRITE = /status:\s*'(updating|deleting)'/;

/** The chokepoint's map from each claimed operation to its status. */
const CLAIMED_STATUSES = [/update:\s*'updating'/, /delete:\s*'deleting'/];

const tsFiles = (dir) => {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return tsFiles(full);
    return entry.name.endsWith('.ts') ? [full] : [];
  });
};

/**
 * An update or delete that sets its status itself skips the in-flight check,
 * so it would run over a live deploy or teardown of the same formation.
 */
describe('formation deploy claim', () => {
  test(`${CHOKEPOINT} claims the updating and deleting statuses`, () => {
    const code = stripComments(
      fs.readFileSync(path.join(srcDir, CHOKEPOINT), 'utf-8')
    );
    for (const claimed of CLAIMED_STATUSES) assert.match(code, claimed);
  });

  test(`only ${CHOKEPOINT} moves a formation to updating or deleting`, () => {
    const hits = tsFiles(srcDir)
      .map((file) => {
        return path.relative(srcDir, file);
      })
      .filter((file) => {
        return file !== CHOKEPOINT;
      })
      .filter((file) => {
        return CLAIMED_WRITE.test(
          stripComments(fs.readFileSync(path.join(srcDir, file), 'utf-8'))
        );
      });
    assert.deepEqual(hits, []);
  });
});
