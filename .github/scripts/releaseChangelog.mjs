/**
 * Refuse a release whose CHANGELOG section does not list every releasable
 * commit of its base since the previous release, whose version is already
 * tagged, or that changes nothing against its base: `main.yml` would fail
 * pushing its tag.
 *
 * `main.yml` tags the release's squash commit, so a commit that reached
 * `main` after `lerna version` ran ships in the release unlisted, and the next
 * release starts from that tag and never lists it. HEAD is the commit under
 * test and HEAD^ its base: the merge-queue entry's parent, or the base of a
 * pull request's merge commit. HEAD releases when it changes `lerna.json`'s
 * version or its subject, or `PR_TITLE` on a pull request, is a release's.
 * Needs the full history and the tags (`fetch-depth: 0`, `fetch-tags: true`).
 *
 * `tests/harness/releaseChangelog.test.mjs` pins these rules.
 *
 * Usage: node .github/scripts/releaseChangelog.mjs
 */
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const RELEASE_SUBJECT = /^chore\(release\):/;

/** The types `conventional-changelog-conventionalcommits` lists by default. */
const LISTED_TYPES = ['feat', 'fix', 'perf', 'revert'];

/** Whether `lerna version` writes the commit into the CHANGELOG. */
export const isReleasable = (args) => {
  const header = args.subject.match(/^(\w+)(?:\([^)]*\))?(!)?:/);
  if (!header) return false;
  return (
    LISTED_TYPES.includes(header[1]) ||
    header[2] === '!' ||
    /^BREAKING[ -]CHANGE:/m.test(args.body)
  );
};

/** The CHANGELOG section of `version`, up to the next version's heading. */
export const releaseSection = (args) => {
  const headings = [...args.changelog.matchAll(/^#{1,2} \[([^\]]+)\]/gm)];
  const index = headings.findIndex((match) => {
    return match[1] === args.version;
  });
  if (index === -1) {
    throw new Error(`CHANGELOG.md has no section for ${args.version}`);
  }
  return args.changelog.slice(
    headings[index].index,
    headings[index + 1]?.index
  );
};

/** A commit is listed by its SHA or by the pull request its subject names. */
const isListed = (args) => {
  const pull = args.commit.subject.match(/\(#(\d+)\)$/)?.[1];
  return (
    args.section.includes(args.commit.sha) ||
    (pull !== undefined && args.section.includes(`/issues/${pull})`))
  );
};

/** The releasable commits of `commits` the section does not list. */
export const unlistedCommits = (args) => {
  return args.commits.filter((commit) => {
    return isReleasable(commit) && !isListed({ commit, section: args.section });
  });
};

const git = (...args) => {
  return execFileSync('git', args, {
    encoding: 'utf-8',
    maxBuffer: 64 * 1024 * 1024,
  });
};

const versionAt = (revision) => {
  return JSON.parse(git('show', `${revision}:lerna.json`)).version;
};

/** The commits of HEAD^ since the previous release commit. */
const baseCommits = () => {
  const previous = git(
    'rev-list',
    '-n1',
    '--extended-regexp',
    `--grep=${RELEASE_SUBJECT.source}`,
    'HEAD^'
  ).trim();
  if (!previous) throw new Error('HEAD^ holds no previous release commit');
  return git('log', '-z', '--format=%H%x1f%s%x1f%b', `${previous}..HEAD^`)
    .split('\0')
    .filter(Boolean)
    .map((record) => {
      const [sha, subject, body] = record.replace(/^\n/, '').split('\x1f');
      return { sha, subject, body };
    });
};

const isTagged = (tag) => {
  return git('tag', '--list', tag).trim() !== '';
};

const main = () => {
  const version = versionAt('HEAD');
  const title = process.env.PR_TITLE || git('log', '-1', '--format=%s').trim();
  if (version === versionAt('HEAD^') && !RELEASE_SUBJECT.test(title)) {
    process.stdout.write('Not a release: lerna.json keeps its version.\n');
    return;
  }
  if (git('diff', '--name-only', 'HEAD^', 'HEAD').trim() === '') {
    throw new Error(
      `Release ${version} has no diff against its base; close it (.claude/rules/release.md).`
    );
  }
  if (isTagged(`v${version}`)) {
    throw new Error(
      `v${version} is already tagged; re-cut the release (.claude/rules/release.md).`
    );
  }
  const section = releaseSection({
    changelog: git('show', 'HEAD:CHANGELOG.md'),
    version,
  });
  const unlisted = unlistedCommits({ commits: baseCommits(), section });
  if (unlisted.length > 0) {
    process.stderr.write(
      `CHANGELOG.md ${version} lists none of these releasable commits of its base; re-cut the release (.claude/rules/release.md):\n` +
        unlisted
          .map((commit) => {
            return `  ${commit.sha} ${commit.subject}\n`;
          })
          .join('')
    );
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`CHANGELOG.md ${version} lists its base.\n`);
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
