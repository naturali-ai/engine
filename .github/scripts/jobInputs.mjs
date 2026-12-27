/**
 * Name the inputs a change touches, one group per set of heavy `pr.yml` jobs
 * that read the same files. A job whose group is untouched skips: its base,
 * `main` or the merge-queue entry ahead, already passed on the same inputs.
 *
 * Each group lists what its jobs do not read, so a path nothing lists starts
 * them, and so does a missing file list (an API error, a truncated answer).
 * `tests/harness/jobInputs.test.mjs` fails on a listed path a job reads.
 *
 * Usage (in CI, with GH_TOKEN set):
 *   node .github/scripts/jobInputs.mjs
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { eventFiles } from './schemaChanges.mjs';

/** What no heavy job reads, but for each group's `read`. */
const UNREAD = [
  /\.md$/,
  /^\.(claude|devanity)\//,
  /^packages\/website\//,
  /^tests\/harness\//,
];

/** The server's own jobs start no container and load neither client. */
const SERVER_UNREAD = [
  ...UNREAD,
  /^Dockerfile$/,
  /^packages\/(app|cli|sdk)\//,
  /^tests\/(docker-compose[^/]*\.yml|[^/]+\.sh|\.tutorialsignore)$/,
  /^tests\/supervision-rehearsal\//,
];

/** What the server's source and tests import from the harness. */
const SERVER_HARNESS = /^tests\/harness\/(sourceText|typescript)\.[a-z.]+$/;

/** By `changes` output: `read` wins over `unread`. */
const JOB_INPUTS = {
  server_tests: {
    unread: SERVER_UNREAD,
    read: [
      SERVER_HARNESS,
      /^packages\/website\/docs\/modules\/guardrails\.md$/,
    ],
  },
  knowledge_eval: {
    unread: SERVER_UNREAD,
    read: [SERVER_HARNESS, /^packages\/website\/docs\/modules\//],
  },
  smoke_tests: { unread: UNREAD, read: [] },
  tutorials: {
    unread: UNREAD,
    read: [/^packages\/website\/docs\/tutorials\//],
  },
};

const matches = ({ patterns, file }) => {
  return patterns.some((pattern) => {
    return pattern.test(file);
  });
};

/** Whether `files` touches each group; `undefined` touches all. */
export const affectedInputs = ({ files }) => {
  return Object.fromEntries(
    Object.entries(JOB_INPUTS).map(([group, { unread, read }]) => {
      const affected =
        !files ||
        files.some((file) => {
          return (
            matches({ patterns: read, file }) ||
            !matches({ patterns: unread, file })
          );
        });
      return [group, affected];
    })
  );
};

const main = () => {
  const files = eventFiles();
  const lines = Object.entries(affectedInputs({ files })).map(
    ([group, affected]) => {
      return `${group}=${affected}\n`;
    }
  );
  process.stdout.write(
    `${files ? `${files.length} files` : 'no file list'}\n${lines.join('')}`
  );
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, lines.join(''));
  }
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
