/**
 * The coverage bar of the server suite, over what all its shards covered
 * together: `node .github/scripts/mergeCoverage.mjs <shard dump dir>...`
 *
 * The bar and the sources it counts are stated here, under a code owner. Jest
 * decides which sources have coverage, so a source without any fails: a test
 * loads it, or `UNCOUNTED` names it.
 */
import fs from 'node:fs';
import path from 'node:path';

// CommonJS module — its named exports are not statically analysable from ESM.
import istanbulCoverage from 'istanbul-lib-coverage';
import ts from 'typescript';

import { readCoverageDumps } from './coverageDump.mjs';

const { createCoverageMap, createCoverageSummary } = istanbulCoverage;

const ALL_SOURCES = { statements: 97, branches: 90, functions: 100, lines: 98 };
// All the functions means all of each source's: the failure names the source.
const EACH_SOURCE = { statements: 75, branches: 75, functions: 100, lines: 75 };

const SRC = 'packages/server/src';

const UNCOUNTED = [
  // Entry points: importing one starts its process.
  'packages/server/src/migrate.ts',
  'packages/server/src/server.ts',
  'packages/server/src/worker.ts',
  'packages/server/src/workerHealthcheck.ts',
  // Data the server reads only as a type.
  'packages/server/src/lib/actorReferences.ts',
  // `unpdf` is loaded by a dynamic import Jest does not run.
  'packages/server/src/lib/pdf.ts',
];

const belowBar = ({ name, summary, bar }) => {
  return Object.entries(bar)
    .filter(([metric, percent]) => {
      return !(summary[metric].pct >= percent);
    })
    .map(([metric, percent]) => {
      return `${name}: ${metric} at ${summary[metric].pct}%, below ${percent}%`;
    });
};

/** A source with only types compiles to nothing a test could cover. */
const hasCode = (source) => {
  const { outputText } = ts.transpileModule(fs.readFileSync(source, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      moduleDetection: ts.ModuleDetectionKind.Force,
      removeComments: true,
      target: ts.ScriptTarget.ESNext,
    },
  });
  return outputText.replace('export {};', '').trim() !== '';
};

const shards = process.argv.slice(2);
const coverageMap = createCoverageMap({});
for (const dir of shards) {
  coverageMap.merge(readCoverageDumps({ dir }));
}
const covered = new Set(coverageMap.files());

// Not a glob, which leaves out names that start with a dot.
const sources = fs
  .readdirSync(SRC, { recursive: true })
  .map((name) => {
    return path.join(SRC, name);
  })
  .filter((source) => {
    return /\.[cm]?[jt]sx?$/.test(source) && !UNCOUNTED.includes(source);
  });
const total = createCoverageSummary();
const failures = sources.flatMap((source) => {
  const file = path.resolve(source);
  if (!covered.has(file)) {
    return hasCode(source) ? [`${source}: no coverage`] : [];
  }
  const summary = coverageMap.fileCoverageFor(file).toSummary();
  total.merge(summary);
  return belowBar({ name: source, summary, bar: EACH_SOURCE });
});
failures.push(
  ...belowBar({ name: 'All sources', summary: total, bar: ALL_SOURCES })
);

const report = [
  `${sources.length} source(s), ${shards.length} shard(s)`,
  ...Object.keys(ALL_SOURCES).map((metric) => {
    return `${metric}: ${total[metric].pct}%`;
  }),
];
process.stdout.write(`${report.join('\n')}\n`);
if (failures.length > 0) {
  process.stderr.write(`${failures.join('\n')}\n`);
  process.exitCode = 1;
}
