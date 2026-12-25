import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { describe, test } from 'node:test';

/**
 * A job that can publish runs only pinned actions and no dependency code. A
 * tag such as `@v6` can be moved to other code, and a dependency's install or
 * build script runs with every credential its job holds.
 */

const ROOT = new URL('../..', import.meta.url).pathname;
const read = (file) => {
  return readFileSync(`${ROOT}${file}`, 'utf-8');
};
const FILES = globSync('.github/{workflows,actions/*}/*.{yml,yaml}', {
  cwd: ROOT,
});

/** Every job of every workflow, with its text. */
const jobs = FILES.filter((file) => {
  return file.startsWith('.github/workflows/');
}).flatMap((file) => {
  const parts = read(file)
    .split(/\njobs:\n/)[1]
    .split(/^ {2}([\w-]+):$/m)
    .slice(1);
  return parts.flatMap((name, index) => {
    return index % 2 ? [] : [{ name, text: parts[index + 1] }];
  });
});

const publishing = jobs.filter(({ text }) => {
  return /id-token: write|secrets\./.test(text);
});

const PACKAGE_MANAGER = /(?:^|run:|&&|;|\|)\s*(?:pnpm|npm|npx)\s/;

/** The `uses:` lines that name an action outside this repository. */
const externalActions = FILES.flatMap((file) => {
  return read(file)
    .split('\n')
    .filter((line) => {
      return /^\s*(?:- )?uses:/.test(line) && !line.includes('uses: ./');
    });
});

const isPinned = (line) => {
  return /uses: [\w./-]+@[0-9a-f]{40} # v\d/.test(line);
};

const runsDependencyCode = (line) => {
  return PACKAGE_MANAGER.test(line) && !line.includes('--ignore-scripts');
};

/** Each line of a publishing job that runs dependency code. */
const dependencyCodeLines = publishing.flatMap(({ name, text }) => {
  return text
    .split('\n')
    .filter(runsDependencyCode)
    .map((line) => {
      return `${name}: ${line.trim()}`;
    });
});

describe('publishing credentials', () => {
  test('every action is pinned to a commit, with its version beside it', () => {
    assert.ok(externalActions.length > 0);
    assert.deepEqual(
      externalActions.filter((line) => {
        return !isPinned(line);
      }),
      []
    );
  });

  test('no job that can publish runs dependency code', () => {
    assert.deepEqual(
      publishing.map(({ name }) => {
        return name;
      }),
      ['release', 'publish-docker']
    );
    assert.deepEqual(dependencyCodeLines, []);
  });
});
