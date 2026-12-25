/**
 * Name the jobs a merge-queue run need not repeat.
 *
 * Each `pull_request` run of `pr.yml` records the tree it tested as an
 * artifact named `tested-tree-<tree>`. A queue entry whose tree equals one a
 * green run of the same PR recorded is the same code: a job that passed there
 * skips here. A job that run skipped did not pass, so it runs here when its
 * own condition holds. The tree differs whenever `main` moved since that run
 * or the queue groups several PRs, and then no job passed. Nor on any error:
 * the gate can only skip.
 *
 * `tests/harness/queueTestGate.test.mjs` pins these rules.
 *
 * Usage (in CI, on `merge_group`, with GH_TOKEN set):
 *   node .github/scripts/queueTestGate.mjs
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

/** The artifact a PR run uploads to record the tree it tested. */
export const testedTreeArtifact = ({ tree }) => {
  return `tested-tree-${tree}`;
};

/** The PR a merge-queue branch (`gh-readonly-queue/<base>/pr-<n>-<sha>`) holds. */
export const pullNumberFromQueueRef = ({ ref }) => {
  const match = ref.match(/gh-readonly-queue\/.+\/pr-(\d+)-[0-9a-f]+$/);
  if (!match) throw new Error(`${ref} is not a merge-queue branch`);
  return Number(match[1]);
};

/** A job's name without its matrix suffix: `Server Tests (1/4)` is `Server Tests`. */
export const jobLabel = ({ name }) => {
  return name.replace(/ \(.*\)$/, '');
};

/** The labels whose every job succeeded. */
const passedLabels = ({ jobs }) => {
  const passed = new Map();
  for (const job of jobs) {
    const label = jobLabel({ name: job.name });
    passed.set(
      label,
      (passed.get(label) ?? true) && job.conclusion === 'success'
    );
  }
  return [...passed]
    .filter(([, ok]) => {
      return ok;
    })
    .map(([label]) => {
      return label;
    })
    .sort();
};

const decide = ({ git, gh, repo, queueRef }) => {
  const number = pullNumberFromQueueRef({ ref: queueRef });
  const tree = git(['rev-parse', 'HEAD^{tree}']);
  const pull = gh(`repos/${repo}/pulls/${number}`);
  const { workflow_runs: runs } = gh(
    `repos/${repo}/actions/workflows/pr.yml/runs?head_sha=${pull.head.sha}&event=pull_request&status=success&per_page=20`
  );

  for (const run of runs) {
    const { total_count: count } = gh(
      `repos/${repo}/actions/runs/${run.id}/artifacts?name=${testedTreeArtifact({ tree })}`
    );
    if (count === 0) continue;

    const { jobs } = gh(
      `repos/${repo}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`
    );
    return {
      passed: passedLabels({ jobs }),
      reason: `#${number} tested this exact tree (run ${run.id})`,
    };
  }

  return {
    passed: [],
    reason: `no green run of #${number} tested tree ${tree}`,
  };
};

/** The gate's verdict. Never throws: on an error no job passed. */
export const runQueueGate = (args) => {
  try {
    return decide(args);
  } catch (error) {
    return {
      passed: [],
      reason: `gate error, running tests: ${error.message}`,
    };
  }
};

const main = () => {
  const run = (command, commandArgs) => {
    return execFileSync(command, commandArgs, { encoding: 'utf-8' }).trim();
  };

  const result = runQueueGate({
    git: (gitArgs) => {
      return run('git', gitArgs);
    },
    gh: (path) => {
      return JSON.parse(run('gh', ['api', path]));
    },
    repo: process.env.GITHUB_REPOSITORY,
    queueRef: process.env.GITHUB_REF,
  });

  const passed = JSON.stringify(result.passed);
  process.stdout.write(`passed=${passed}: ${result.reason}\n`);

  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `passed=${passed}\n`);
  }

  if (process.env.GITHUB_STEP_SUMMARY) {
    const verdict =
      result.passed.length > 0
        ? `Not repeating ${result.passed.join(', ')}`
        : 'Running every job';
    fs.appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `### Queue test gate\n\n${verdict}: ${result.reason}\n`
    );
  }
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
