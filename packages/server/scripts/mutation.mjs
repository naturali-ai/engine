// `pnpm mutation`: one Stryker run per module, against only the lib tests that
// cover it, since every database test file a mutant loads clones a database.
// Each run writes `reports/mutation/<module>.{json,html}`.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { lightTestFiles } from '../tests/unit/lightProject.mjs';

/**
 * Each mutated `src/lib` module and the `tests/lib` files whose coverage
 * reaches it. Only modules a lib test reaches: one only `rest/` tests reach
 * scores 0%.
 */
export const MUTATION_TARGETS = {
  chunking: ['chunking'],
  dag: ['dag'],
  eventMatching: ['eventMatching'],
  filePaths: ['filePaths'],
  formationsConditions: ['formationsConditions'],
  formationsHelpers: ['formationsHelpers', 'formationsValidation'],
  iamEngine: [
    'iam',
    'iamRegistrations',
    'organizationPolicies',
    'permissionCatalog',
  ],
  ingestionRuleMatching: ['ingestionRuleMatching'],
  knowledgeRanking: ['knowledgeRanking'],
  orchestrationValidation: ['orchestrationValidation'],
  policyCompiler: [
    'policyCompiler',
    'policyCompilerChildren',
    'policyCompilerParentTags',
    'policyCompilerPatternTable',
  ],
  priceCompute: ['priceCompute'],
};

/** `stryker.config.mjs` reads the module of a run from it. */
const MODULE_ENV = 'MUTATION_MODULE';

const REPORTS = 'reports/mutation';

const LIB_TESTS = fileURLToPath(
  new URL('../tests/unit/tests/lib/', import.meta.url)
);

let lightFiles;

/** `light` when every test of the run is light, so it needs no database. */
const setupOf = (args) => {
  lightFiles ??= new Set(lightTestFiles());
  return args.tests.every((name) => {
    return lightFiles.has(path.join(LIB_TESTS, `${name}.test.ts`));
  })
    ? 'light'
    : 'database';
};

export const mutationTarget = (args) => {
  const tests = Object.hasOwn(MUTATION_TARGETS, args.module ?? '')
    ? MUTATION_TARGETS[args.module]
    : undefined;
  if (!tests) {
    throw new Error(
      `${MODULE_ENV}=${args.module} names no mutation target: run \`pnpm mutation\`.`
    );
  }
  return {
    mutate: [`src/lib/${args.module}.ts`],
    setup: setupOf({ tests }),
    testMatch: tests.map((name) => {
      return `<rootDir>/tests/lib/${name}.test.ts`;
    }),
    jsonReport: `${REPORTS}/${args.module}.json`,
    htmlReport: `${REPORTS}/${args.module}.html`,
    incrementalFile: `${REPORTS}/${args.module}.incremental.json`,
  };
};

export const targetFromEnv = () => {
  return mutationTarget({ module: process.env[MODULE_ENV] });
};

const DETECTED = new Set(['Killed', 'Timeout']);
const UNDETECTED = new Set(['Survived', 'NoCoverage']);

/** Stryker's mutation score; a Timeout no hit limit explains may hide a survivor. */
export const summarize = (args) => {
  const mutants = Object.values(args.report.files).flatMap((file) => {
    return file.mutants;
  });
  const count = (predicate) => {
    return mutants.filter(predicate).length;
  };
  const detected = count((mutant) => {
    return DETECTED.has(mutant.status);
  });
  const undetected = count((mutant) => {
    return UNDETECTED.has(mutant.status);
  });
  return {
    score: (detected / (detected + undetected)) * 100,
    unexplainedTimeouts: count((mutant) => {
      return (
        mutant.status === 'Timeout' &&
        !mutant.statusReason?.startsWith('Hit limit reached')
      );
    }),
  };
};

const main = () => {
  const lines = [];
  let failed = false;
  for (const module of Object.keys(MUTATION_TARGETS)) {
    const started = Date.now();
    // The CLI, one process per run: under Stryker's API, Jest cannot resolve
    // the `babel-jest` that `@ttoss/config` names.
    const run = spawnSync('pnpm', ['exec', 'stryker', 'run'], {
      env: { ...process.env, [MODULE_ENV]: module },
      stdio: 'inherit',
    });
    const minutes = ((Date.now() - started) / 60_000).toFixed(1);
    if (run.status !== 0) {
      failed = true;
      lines.push(`${module}: stryker exited ${run.status}, ${minutes} min`);
      continue;
    }
    const { jsonReport } = mutationTarget({ module });
    const summary = summarize({
      report: JSON.parse(fs.readFileSync(jsonReport, 'utf8')),
    });
    failed ||= summary.unexplainedTimeouts > 0;
    lines.push(
      `${module}: score ${summary.score.toFixed(2)}, ` +
        `${summary.unexplainedTimeouts} timeouts without a hit limit, ${minutes} min`
    );
  }
  console.log(lines.join('\n'));
  process.exitCode = failed ? 1 : 0;
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
