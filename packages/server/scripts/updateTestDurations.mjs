// Rewrites `tests/unit/testDurations.json`, which `durationSequencer.mjs`
// balances the CI shards by, from Jest `--json` reports of one or more full runs
// (three or more even out what a runner stalled on). `test-durations.yml` runs
// it daily through `.github/scripts/refreshTestDurations.mjs`; by hand:
//   gh run download <run_id> -p 'coverage-shard-*' -D <dir>/<run_id>
//   node scripts/updateTestDurations.mjs <dir>/*/*/test-report.json
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  durationKey,
  DURATIONS_FILE,
} from '../tests/unit/durationSequencer.mjs';

const median = ({ values }) => {
  const sorted = [...values].sort((a, b) => {
    return a - b;
  });
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
};

/**
 * The seconds each file of one shard took. A worker's first file also loads
 * the modules the later ones reuse, so its time outside tests is capped at the
 * shard's median: recorded, it would weigh down whichever file came first.
 */
const shardFiles = ({ report }) => {
  const files = report.testResults.map((result) => {
    const seconds = (result.endTime - result.startTime) / 1000;
    const inTests = (result.assertionResults ?? []).reduce((sum, test) => {
      return sum + (test.duration ?? 0) / 1000;
    }, 0);
    return {
      key: durationKey({ testPath: result.name }),
      startTime: result.startTime,
      endTime: result.endTime,
      inTests,
      outside: Math.max(0, seconds - inTests),
    };
  });
  const firstEnd = files.reduce((min, file) => {
    return Math.min(min, file.endTime);
  }, Infinity);
  const usual = median({
    values: files.map((file) => {
      return file.outside;
    }),
  });
  return files.map((file) => {
    const outside =
      file.startTime < firstEnd ? Math.min(file.outside, usual) : file.outside;
    return { key: file.key, seconds: file.inTests + outside };
  });
};

/**
 * Runners of one label differ in speed by up to 1.7x, so each shard is scaled
 * to the same median file before a file's runs are compared.
 */
export const durationsFromReports = ({ reports }) => {
  const shards = reports.map((report) => {
    const files = shardFiles({ report });
    const middle = median({
      values: files.map((file) => {
        return file.seconds;
      }),
    });
    return { files, middle };
  });
  const usual = median({
    values: shards.map((shard) => {
      return shard.middle;
    }),
  });
  const runs = {};
  for (const { files, middle } of shards) {
    const scale = middle > 0 ? usual / middle : 1;
    for (const { key, seconds } of files) {
      (runs[key] ??= []).push(seconds * scale);
    }
  }
  return Object.fromEntries(
    Object.entries(runs)
      .map(([key, values]) => {
        return [key, Math.round(median({ values }) * 10) / 10];
      })
      .sort(([a], [b]) => {
        return a < b ? -1 : 1;
      })
  );
};

/** The file's text: what a refresh compares and writes. */
export const formatDurations = ({ durations }) => {
  return `${JSON.stringify(durations, null, 2)}\n`;
};

const main = () => {
  const files = process.argv.slice(2);
  if (files.length === 0) {
    console.error('usage: updateTestDurations.mjs <test-report.json>...');
    process.exit(1);
  }
  const durations = durationsFromReports({
    reports: files.map((file) => {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    }),
  });
  fs.writeFileSync(DURATIONS_FILE, formatDurations({ durations }));
  console.log(`${Object.keys(durations).length} files -> ${DURATIONS_FILE}`);
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
