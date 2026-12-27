import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

/**
 * The version and changelog `lerna version` cuts from a squash commit, under
 * this repository's `lerna.json`. The commit subject is the pull request's
 * title, so the `!` in it must be enough to release a breaking change.
 */

const ROOT = new URL('../..', import.meta.url).pathname;
const LERNA = join(ROOT, 'node_modules/@lerna-lite/cli/dist/cli.js');
const CONFIG = JSON.parse(readFileSync(join(ROOT, 'lerna.json'), 'utf-8'));

const repositories = [];

after(() => {
  for (const directory of repositories) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/** Cuts a release of a package at 0.5.1 whose only change is `message`. */
const cutRelease = (args) => {
  const cwd = mkdtempSync(join(tmpdir(), 'release-bump-'));
  repositories.push(cwd);
  const git = (...rest) => {
    return execFileSync('git', rest, { cwd, encoding: 'utf-8' });
  };
  const write = (file, content) => {
    writeFileSync(join(cwd, file), JSON.stringify(content));
  };
  const { createRelease: _, ...version } = CONFIG.command.version;

  mkdirSync(join(cwd, 'packages/a'), { recursive: true });
  write('package.json', { name: 'root', private: true });
  write('packages/a/package.json', { name: 'a', version: '0.5.1' });
  write('lerna.json', {
    ...CONFIG,
    version: '0.5.1',
    npmClient: 'npm',
    command: { version: { ...version, syncWorkspaceLock: false } },
  });
  writeFileSync(join(cwd, 'pnpm-workspace.yaml'), 'packages: ["packages/*"]\n');

  git('init', '--quiet', '--initial-branch=main');
  git('config', 'user.name', 'test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'tag.gpgsign', 'false');
  git('remote', 'add', 'origin', 'https://github.com/example/example.git');
  git('add', '.');
  git('commit', '--quiet', '-m', 'chore: start');
  git('tag', '-a', 'v0.5.1', '-m', 'v0.5.1');
  writeFileSync(join(cwd, 'packages/a/index.js'), '');
  git('add', '.');
  git('commit', '--quiet', '-m', args.message);

  execFileSync(
    process.execPath,
    [LERNA, 'version', '--yes', '--no-push', '--loglevel', 'error'],
    { cwd, stdio: 'pipe' }
  );
  return {
    version: JSON.parse(readFileSync(join(cwd, 'lerna.json'), 'utf-8')).version,
    changelog: readFileSync(join(cwd, 'CHANGELOG.md'), 'utf-8'),
  };
};

describe('the release cut from a squash commit', () => {
  for (const type of ['feat', 'fix', 'refactor']) {
    test(`\`${type}!\` alone is a minor and a breaking entry`, () => {
      const { version, changelog } = cutRelease({
        message: `${type}(api)!: drop the old field (#7)`,
      });
      assert.equal(version, '0.6.0');
      assert.match(changelog, /BREAKING CHANGES\n+[^\n]*drop the old field/);
    });
  }

  test('a footer is the text of the breaking entry', () => {
    const { version, changelog } = cutRelease({
      message:
        'feat(api)!: drop the old field (#7)\n\nBREAKING CHANGE: send `name` instead.',
    });
    assert.equal(version, '0.6.0');
    assert.match(changelog, /BREAKING CHANGES\n+[^\n]*send `name` instead/);
  });

  test('a feature is a minor and a fix a patch', () => {
    assert.equal(
      cutRelease({ message: 'feat(api): add a field (#7)' }).version,
      '0.6.0'
    );
    assert.equal(
      cutRelease({ message: 'fix(api): keep the field (#7)' }).version,
      '0.5.2'
    );
  });
});
