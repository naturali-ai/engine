import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  git,
  isTagPushed,
  newestTaggedVersion,
  publishedVersions,
} from './releaseTags.mjs';

describe('newest tagged version on fixtures', () => {
  test('skips every untagged version, not only the latest', () => {
    const tagged = new Set(['0.172.4', '0.172.3']);
    assert.equal(
      newestTaggedVersion({
        versions: ['0.173.1', '0.173.0', '0.172.4', '0.172.3'],
        isTagged: (version) => {
          return tagged.has(version);
        },
      }),
      '0.172.4'
    );
  });

  test('no tagged version fails closed', () => {
    assert.throws(() => {
      return newestTaggedVersion({
        versions: ['0.1.0'],
        isTagged: () => {
          return false;
        },
      });
    });
  });
});

describe('release tag fetched by several test files at once', () => {
  const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
  const FILES = 4;

  const run = (args) => {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, ['-e', args.script], {
        cwd: args.cwd,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let stderr = '';
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
      });
      child.on('close', (code) => {
        resolve({ code, stderr });
      });
    });
  };

  test('each one finds the tag in a shallow clone that lacks it', async () => {
    const version = newestTaggedVersion({
      versions: publishedVersions(),
      isTagged: isTagPushed,
    });
    const clone = fs.mkdtempSync(path.join(os.tmpdir(), 'release-tag-'));
    try {
      git([
        'clone',
        '--quiet',
        '--depth=1',
        '--no-tags',
        `file://${repoRoot}`,
        clone,
      ]);
      const origin = git(['remote', 'get-url', 'origin']).trim();
      execFileSync('git', ['remote', 'set-url', 'origin', origin], {
        cwd: clone,
      });
      // A fetch leaves maintenance running in the background, still writing
      // into the clone while it is removed.
      execFileSync('git', ['config', 'maintenance.auto', 'false'], {
        cwd: clone,
      });
      fs.copyFileSync(
        path.join(repoRoot, 'tests/harness/releaseTags.mjs'),
        path.join(clone, 'tests/harness/releaseTags.mjs')
      );
      const script = `import('./tests/harness/releaseTags.mjs').then((m) => m.releaseTag(${JSON.stringify(version)}))`;
      const results = await Promise.all(
        Array.from({ length: FILES }, () => {
          return run({ cwd: clone, script });
        })
      );
      for (const result of results) {
        assert.equal(result.code, 0, result.stderr);
      }
    } finally {
      fs.rmSync(clone, { recursive: true, force: true });
    }
  });
});
