/**
 * Refresh `packages/server/tests/unit/testDurations.json` from the
 * `coverage-shard-*` reports of the latest green merge-queue runs of `pr.yml`,
 * and propose it on one standing pull request when it changes. A merge-queue
 * run tests what reaches `main`, so its files are the ones the shards weigh.
 *
 * `tests/harness/refreshTestDurations.test.mjs` pins what it reads and writes.
 *
 * Usage (in CI, with GH_TOKEN set and `main` checked out):
 *   node .github/scripts/refreshTestDurations.mjs
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  durationsFromReports,
  formatDurations,
} from '../../packages/server/scripts/updateTestDurations.mjs';
import { DURATIONS_FILE } from '../../packages/server/tests/unit/durationSequencer.mjs';

export const REFRESH_BRANCH = 'ci/test-durations';
export const MIN_RUNS = 3;
const MAX_RUNS = 5;
const TITLE = 'ci(server): refresh testDurations.json from green runs';
const BODY =
  '`test-durations.yml` regenerates `packages/server/tests/unit/testDurations.json` from the ' +
  '`coverage-shard-*` reports of the latest green merge-queue runs ' +
  '(`.github/scripts/refreshTestDurations.mjs`).';
const SHARD_JOB = /^Server Tests \((\d+)\/(\d+)\)$/;
const BOT = 'github-actions[bot]';
const BOT_EMAIL = '41898282+github-actions[bot]@users.noreply.github.com';

/** Whether every server shard of the run passed and its report is still kept. */
const reportsKept = ({ api, repo, id }) => {
  const { jobs } = api({
    path: `repos/${repo}/actions/runs/${id}/jobs?filter=latest&per_page=100`,
  });
  const shards = jobs.flatMap(({ name, conclusion }) => {
    const match = name.match(SHARD_JOB);
    return match ? [{ total: Number(match[2]), conclusion }] : [];
  });
  const total = shards[0]?.total ?? 0;
  const passed =
    total > 0 &&
    shards.length === total &&
    shards.every((shard) => {
      return shard.total === total && shard.conclusion === 'success';
    });
  if (!passed) return false;
  const { artifacts } = api({
    path: `repos/${repo}/actions/runs/${id}/artifacts?per_page=100`,
  });
  const kept = new Set(
    artifacts
      .filter(({ expired }) => {
        return !expired;
      })
      .map(({ name }) => {
        return name;
      })
  );
  return Array.from({ length: total }, (_, index) => {
    return `coverage-shard-${index + 1}`;
  }).every((name) => {
    return kept.has(name);
  });
};

/** The latest green merge-queue runs whose every shard report is kept. */
const greenShardRuns = ({ api, repo }) => {
  const { workflow_runs: runs } = api({
    path: `repos/${repo}/actions/workflows/pr.yml/runs?event=merge_group&status=completed&per_page=50`,
  });
  const chosen = [];
  for (const { id, conclusion } of runs) {
    if (chosen.length === MAX_RUNS) break;
    if (conclusion === 'success' && reportsKept({ api, repo, id })) {
      chosen.push(id);
    }
  }
  return chosen;
};

const readReports = ({ dir }) => {
  return fs
    .readdirSync(dir)
    .filter((shard) => {
      return shard.startsWith('coverage-shard-');
    })
    .map((shard) => {
      return JSON.parse(
        fs.readFileSync(path.join(dir, shard, 'test-report.json'), 'utf8')
      );
    });
};

const propose = ({ api, git, repo, file }) => {
  git(['switch', '-C', REFRESH_BRANCH]);
  git(['add', file]);
  git([
    '-c',
    `user.name=${BOT}`,
    '-c',
    `user.email=${BOT_EMAIL}`,
    'commit',
    '-m',
    TITLE,
  ]);
  git(['push', '--force', 'origin', REFRESH_BRANCH]);
  const [owner] = repo.split('/');
  const open = api({
    path: `repos/${repo}/pulls?head=${owner}:${REFRESH_BRANCH}&state=open`,
  });
  if (open.length > 0) {
    return { outcome: 'updated', url: open[0].html_url };
  }
  const pull = api({
    method: 'POST',
    path: `repos/${repo}/pulls`,
    fields: { title: TITLE, head: REFRESH_BRANCH, base: 'main', body: BODY },
  });
  return { outcome: 'opened', url: pull.html_url };
};

export const refreshTestDurations = ({
  api,
  git,
  download,
  repo,
  file,
  dir,
}) => {
  const runs = greenShardRuns({ api, repo });
  if (runs.length < MIN_RUNS) {
    return { outcome: 'too-few-runs', runs };
  }
  const reports = runs.flatMap((runId) => {
    const runDir = path.join(dir, String(runId));
    download({ runId, dir: runDir });
    return readReports({ dir: runDir });
  });
  const text = formatDurations({
    durations: durationsFromReports({ reports }),
  });
  if (text === fs.readFileSync(file, 'utf8')) {
    return { outcome: 'unchanged', runs };
  }
  fs.writeFileSync(file, text);
  return { ...propose({ api, git, repo, file }), runs };
};

const main = () => {
  const run = (command, args) => {
    return execFileSync(command, args, { encoding: 'utf-8' }).trim();
  };
  const result = refreshTestDurations({
    api: ({ path: apiPath, method = 'GET', fields = {} }) => {
      const flags = Object.entries(fields).flatMap(([key, value]) => {
        return ['-f', `${key}=${value}`];
      });
      return JSON.parse(
        run('gh', ['api', '--method', method, apiPath, ...flags])
      );
    },
    git: (args) => {
      return run('git', args);
    },
    download: ({ runId, dir }) => {
      run('gh', [
        'run',
        'download',
        String(runId),
        '-p',
        'coverage-shard-*',
        '-D',
        dir,
      ]);
    },
    repo: process.env.GITHUB_REPOSITORY,
    file: DURATIONS_FILE,
    dir: fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-shards-')),
  });
  const summary = `${result.outcome} from runs ${result.runs.join(', ')}${result.url ? `: ${result.url}` : ''}`;
  process.stdout.write(`${summary}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `### Test durations\n\n${summary}\n`
    );
  }
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
