import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

/**
 * `main.yml` tags the release's squash commit, so a releasable commit that
 * reached `main` after `lerna version` ran ships unlisted, and the next
 * release starts from that tag and never lists it. `pr.yml` refuses such a
 * release on the merge queue's commit.
 */

const ROOT = new URL('../..', import.meta.url).pathname;
const SCRIPT = join(ROOT, '.github/scripts/releaseChangelog.mjs');
const PR_WORKFLOW = readFileSync(`${ROOT}.github/workflows/pr.yml`, 'utf-8');

const repositories = [];

after(() => {
  for (const directory of repositories) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/** A `main` whose last release is 0.1.0, with one listed fix after it. */
const repository = () => {
  const cwd = mkdtempSync(join(tmpdir(), 'release-changelog-'));
  repositories.push(cwd);
  const git = (...rest) => {
    return execFileSync('git', rest, { cwd, encoding: 'utf-8' }).trim();
  };
  const commit = (args) => {
    for (const [file, content] of Object.entries(args.files ?? {})) {
      writeFileSync(join(cwd, file), content);
    }
    git('add', '--all');
    git('commit', '--quiet', '--allow-empty', '-m', args.message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '--quiet', '--initial-branch=main');
  git('config', 'user.name', 'test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  commit({
    message: 'chore(release): publish 0.1.0 (#1)',
    files: {
      'lerna.json': JSON.stringify({ version: '0.1.0' }),
      'CHANGELOG.md': '# Change Log\n\n## [0.1.0](x) (2026-01-01)\n',
    },
  });
  git('tag', 'v0.1.0');
  const fix = commit({ message: 'fix(server): a listed fix (#2)' });
  return { cwd, git, commit, fix };
};

/** Squashes a 0.2.0 release whose CHANGELOG section lists `entries`. */
const squashRelease = (args) => {
  const section = args.entries
    .map((entry) => {
      return `* ${entry}\n`;
    })
    .join('');
  return args.repo.commit({
    message: 'chore(release): publish 0.2.0 (#9)',
    files: {
      'lerna.json': JSON.stringify({ version: '0.2.0' }),
      'CHANGELOG.md': `# Change Log\n\n## [0.2.0](x) (2026-01-02)\n\n### Bug Fixes\n\n${section}\n## [0.1.0](x) (2026-01-01)\n`,
    },
  });
};

const check = (args) => {
  return spawnSync('node', [SCRIPT], {
    cwd: args.cwd,
    encoding: 'utf-8',
    env: { ...process.env, PR_TITLE: args.title ?? '' },
  });
};

const listed = (sha) => {
  return `**server:** a listed fix ([#2](https://github.com/o/r/issues/2)) ([${sha.slice(0, 7)}](https://github.com/o/r/commit/${sha}))`;
};

describe('a release lists every releasable commit of its base', () => {
  test('refuses a releasable commit merged after the release was cut', () => {
    const repo = repository();
    const late = repo.commit({ message: 'feat(server)!: a late change (#3)' });
    squashRelease({ repo, entries: [listed(repo.fix)] });

    const result = check(repo);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, new RegExp(late));
    assert.match(result.stderr, /a late change/);
    assert.doesNotMatch(result.stderr, new RegExp(repo.fix));
  });

  test('counts a breaking change of a hidden type, by `!` or footer', () => {
    const repo = repository();
    repo.commit({ message: 'refactor(server)!: a hidden break (#3)' });
    repo.commit({
      message:
        'chore(server): a footer break (#4)\n\nBREAKING CHANGE: it breaks',
    });
    squashRelease({ repo, entries: [listed(repo.fix)] });

    const result = check(repo);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /a hidden break/);
    assert.match(result.stderr, /a footer break/);
  });

  test('passes a release listing each, by commit or pull request', () => {
    const repo = repository();
    repo.commit({ message: 'feat(server)!: a breaking note (#3)' });
    repo.commit({ message: 'docs(website): not releasable (#4)' });
    squashRelease({
      repo,
      entries: [
        listed(repo.fix),
        '**server:** a breaking note ([#3](https://github.com/o/r/issues/3))',
      ],
    });

    const result = check(repo);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  });

  test('passes a commit that releases nothing', () => {
    const repo = repository();
    repo.commit({ message: 'feat(server): unreleased yet (#3)' });

    const result = check(repo);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  });

  test('fails closed on a release whose CHANGELOG has no section for it', () => {
    const repo = repository();
    repo.commit({
      message: 'chore(release): publish 0.2.0 (#9)',
      files: { 'lerna.json': JSON.stringify({ version: '0.2.0' }) },
    });

    const result = check(repo);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /0\.2\.0/);
  });
});

describe('a release cuts a version not yet released', () => {
  test('refuses a release whose version is already tagged', () => {
    const repo = repository();
    repo.git('tag', 'v0.2.0');
    squashRelease({ repo, entries: [listed(repo.fix)] });

    const result = check(repo);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /v0\.2\.0/);
  });

  test('refuses a release commit with no diff against its base', () => {
    const repo = repository();
    squashRelease({ repo, entries: [listed(repo.fix)] });
    repo.commit({ message: 'chore(release): publish 0.2.0 (#10)' });

    const result = check(repo);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /no diff/);
  });

  test('refuses a release pull request with no diff, by its title', () => {
    const repo = repository();
    repo.commit({ message: 'Merge abc into def' });

    const result = check({
      ...repo,
      title: 'chore(release): publish packages',
    });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /no diff/);
  });

  test('passes an empty commit that is not a release', () => {
    const repo = repository();
    repo.commit({ message: 'Merge abc into def' });

    const result = check({ ...repo, title: 'fix(server): a fix' });
    assert.equal(result.status, 0, result.stdout + result.stderr);
  });
});

/** The text of one top-level job, from its key to the next job's. */
const jobBlock = (name) => {
  const start = PR_WORKFLOW.indexOf(`\n  ${name}:\n`);
  assert.notEqual(start, -1, `pr.yml has no \`${name}\` job`);
  const rest = PR_WORKFLOW.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z-]+:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
};

describe('pr.yml runs the check on the merge-queue commit', () => {
  test('pr.yml runs on merge_group', () => {
    assert.match(PR_WORKFLOW, /\non:\n(?: {2}\S.*\n)*? {2}merge_group:/);
  });

  test('the job runs on every event, over the full history', () => {
    const job = jobBlock('release-changelog');
    assert.doesNotMatch(job, /\n {4}if:/);
    assert.match(job, /fetch-depth: 0/);
    assert.match(job, /fetch-tags: true/);
    assert.match(
      job,
      /PR_TITLE: \$\{\{ github\.event\.pull_request\.title \}\}/
    );
    assert.match(job, /run: node \.github\/scripts\/releaseChangelog\.mjs/);
  });

  test('gates All Checks Passed', () => {
    const job = jobBlock('all-checks');
    assert.match(job, /needs:[\s\S]*- release-changelog/);
    assert.match(job, /\$\{\{ needs\.release-changelog\.result \}\}/);
  });
});
