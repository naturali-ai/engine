import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { describe, test } from 'node:test';

/**
 * A dependency's install or build script runs with every credential its job
 * holds, and a tag such as `@v6` can be moved to other code. So every action
 * is pinned to a commit, and a job that holds a publishing credential runs
 * nothing but pinned actions and the commands listed here. The image build of
 * `publish-docker` does run dependency code, inside BuildKit: the job hands
 * that build no secret.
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

const WORKFLOW_HEADERS = FILES.filter((file) => {
  return file.startsWith('.github/workflows/');
}).map((file) => {
  return read(file).split(/\njobs:\n/)[0];
});

const publishing = jobs.filter(({ text }) => {
  return /id-token: write|\bsecrets\b/.test(text);
});

/** Every command a job that can publish may run, verbatim. */
const COMMANDS = [
  'pnpm install --frozen-lockfile --ignore-scripts --prod --filter @naturali/engine-cli...',
  'pnpm --filter @naturali/engine-sdk publish --no-git-checks --ignore-scripts',
  'pnpm --filter @naturali/engine-cli publish --no-git-checks --ignore-scripts',
  'aws s3 sync packages/website/build/ s3://naturali-engine-site-286273777423/engine/ --delete',
  "aws cloudfront create-invalidation --distribution-id E2YQXAL53TBNE6 --paths '/engine/*'",
];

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

const indentOf = (line) => {
  return line.search(/\S/);
};

/** The command lines of a job's `run:` steps, one per line of script. */
const commandsOf = ({ text }) => {
  const lines = text.split('\n');
  return lines.flatMap((line, index) => {
    const run = line.match(/^\s*(?:- )?run:\s*(.*)$/);
    if (!run) return [];
    if (!/^[|>][+-]?$/.test(run[1])) return [run[1]];

    const indent = indentOf(line.replace('- ', '  '));
    const rest = lines.slice(index + 1);
    const end = rest.findIndex((next) => {
      return next.trim() !== '' && indentOf(next) <= indent;
    });
    return rest
      .slice(0, end === -1 ? rest.length : end)
      .map((next) => {
        return next.trim();
      })
      .filter(Boolean);
  });
};

/** What a job that can publish runs beyond pinned actions and `COMMANDS`. */
const strayLines = publishing.flatMap((job) => {
  const local = job.text.split('\n').filter((line) => {
    return /^\s*(?:- )?uses: \.\//.test(line);
  });
  const commands = commandsOf(job).filter((command) => {
    return !COMMANDS.includes(command);
  });
  return [...local, ...commands].map((line) => {
    return `${job.name}: ${line.trim()}`;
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

  test('only release and publish-docker hold a publishing credential', () => {
    assert.deepEqual(
      publishing.map(({ name }) => {
        return name;
      }),
      ['release', 'publish-docker']
    );
    // Granted at the top of a workflow, it would reach every job.
    for (const header of WORKFLOW_HEADERS) {
      assert.doesNotMatch(header, /id-token|write-all|\bsecrets\b/);
    }
  });

  test('a job that can publish runs only pinned actions and listed commands', () => {
    assert.deepEqual(strayLines, []);
    assert.ok(
      COMMANDS.every((command) => {
        return (
          !/\b(?:pnpm|npm)\b/.test(command) ||
          command.includes('--ignore-scripts')
        );
      })
    );
  });

  test('the image build is handed no secret', () => {
    const { text } = publishing.find(({ name }) => {
      return name === 'publish-docker';
    });
    const [, build] = text.split(/uses: docker\/build-push-action@/);

    assert.ok(build, 'publish-docker has no build-push-action step');
    assert.doesNotMatch(
      build.split(/\n {6}- /)[0],
      /^\s*(?:secrets|secret-files|secret-envs|ssh|build-args):/m
    );
  });
});
