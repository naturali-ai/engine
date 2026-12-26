import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import jestConfig from '../../packages/server/tests/unit/jest.config.ts';
import {
  readCoverageDumps,
  writeCoverageDump,
} from '../../scripts/coverageDump.mjs';

/**
 * Each server test file writes its coverage counters to disk, and no coverage
 * map crosses to Jest's parent. What the dumps merge to must be what Jest
 * itself would have reported.
 */

const ROOT = path.resolve(import.meta.dirname, '../..');
const SERVER = path.join(ROOT, 'packages/server');
const PR = fs.readFileSync(path.join(ROOT, '.github/workflows/pr.yml'), 'utf8');

/** The projects the server config declares, or itself when it declares none. */
const projects = jestConfig.projects ?? [jestConfig];

/** Lib tests that need no database; they share modules, so dumps overlap. */
const SAMPLE = ['iam', 'organizationPolicies', 'filePaths'];

let dir;
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'naturali-engine-dump-'));
});
after(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/** The coverage and the report of one real Jest run over the sample. */
const runSample = ({ name, env }) => {
  const out = path.join(dir, name);
  const report = path.join(dir, `${name}.json`);
  const config = {
    ...jestConfig,
    ...projects.at(-1),
    rootDir: path.join(SERVER, 'tests/unit'),
    coverageDirectory: out,
    coverageReporters: ['json'],
    coverageThreshold: undefined,
    projects: undefined,
    globalSetup: undefined,
    globalTeardown: undefined,
    setupFilesAfterEnv: [],
    testMatch: SAMPLE.map((file) => {
      return `<rootDir>/tests/lib/${file}.test.ts`;
    }),
  };
  execFileSync(
    'pnpm',
    [
      'exec',
      'jest',
      `--config=${JSON.stringify(config)}`,
      '--maxWorkers=2',
      '--json',
      `--outputFile=${report}`,
    ],
    { cwd: SERVER, env: { ...process.env, ...env }, stdio: 'pipe' }
  );
  return {
    coverage: JSON.parse(
      fs.readFileSync(path.join(out, 'coverage-final.json'), 'utf8')
    ),
    report: JSON.parse(fs.readFileSync(report, 'utf8')),
  };
};

/** Which statements, functions and branch arms of each file ran. */
const hitSets = (coverage) => {
  const hits = (counters) => {
    return Object.entries(counters).map(([id, count]) => {
      return [
        id,
        [count].flat().map((times) => {
          return times > 0;
        }),
      ];
    });
  };
  return Object.fromEntries(
    Object.entries(coverage)
      .sort(([a], [b]) => {
        return a < b ? -1 : 1;
      })
      .map(([file, { s, f, b, statementMap, fnMap, branchMap }]) => {
        return [
          file,
          {
            hit: { s: hits(s), f: hits(f), b: hits(b) },
            statementMap,
            fnMap,
            branchMap,
          },
        ];
      })
  );
};

test('every project of the server Jest config runs in the environment that dumps', () => {
  for (const project of projects) {
    assert.equal(
      project.testEnvironment,
      '<rootDir>/coverageEnvironment.mjs',
      project.displayName
    );
  }
});

describe('a run that dumps its coverage', () => {
  let jest;
  let dumped;
  let dumps;
  before(() => {
    dumps = path.join(dir, 'dumps');
    jest = runSample({ name: 'jest', env: { COVERAGE_DUMP_DIR: '' } });
    dumped = runSample({ name: 'dumped', env: { COVERAGE_DUMP_DIR: dumps } });
  });

  test('merges to the hit set Jest reports', () => {
    const merged = readCoverageDumps({ dir: dumps });
    assert.ok(Object.keys(jest.coverage).length > 20);
    assert.deepEqual(hitSets(merged), hitSets(jest.coverage));
  });

  test('sends no coverage map to the parent', () => {
    assert.deepEqual(dumped.coverage, {});
    assert.deepEqual(dumped.report.coverageMap, {});
    assert.equal(dumped.report.numPassedTestSuites, SAMPLE.length);
  });

  test('writes one dump per test file', () => {
    assert.equal(fs.readdirSync(dumps).length, SAMPLE.length);
  });
});

const fileCoverage = ({ hash = 'h', s, f = {}, b = {} }) => {
  return {
    path: '/repo/src/a.ts',
    hash,
    statementMap: { 0: {}, 1: {} },
    fnMap: {},
    branchMap: {},
    s,
    f,
    b,
  };
};

describe('readCoverageDumps', () => {
  const write = ({ name, coverages }) => {
    const target = path.join(dir, name);
    for (const coverage of coverages) {
      writeCoverageDump({
        dir: target,
        coverage: { '/repo/src/a.ts': coverage },
      });
    }
    return target;
  };

  test('sums the counters of every dump', () => {
    const target = write({
      name: 'sum',
      coverages: [
        fileCoverage({ s: { 0: 1, 1: 0 }, f: { 0: 2 }, b: { 0: [0, 1] } }),
        fileCoverage({ s: { 0: 1, 1: 3 }, f: { 0: 0 }, b: { 0: [4, 1] } }),
      ],
    });
    const { s, f, b } = readCoverageDumps({ dir: target })['/repo/src/a.ts'];
    assert.deepEqual(
      { s, f, b },
      {
        s: { 0: 2, 1: 3 },
        f: { 0: 2 },
        b: { 0: [4, 2] },
      }
    );
  });

  test('refuses dumps of two versions of one file', () => {
    const target = write({
      name: 'versions',
      coverages: [
        fileCoverage({ s: { 0: 1, 1: 0 } }),
        fileCoverage({ hash: 'other', s: { 0: 1, 1: 0 } }),
      ],
    });
    assert.throws(() => {
      return readCoverageDumps({ dir: target });
    }, /\/repo\/src\/a\.ts/);
  });

  test('refuses a directory without dumps', () => {
    const empty = path.join(dir, 'empty');
    fs.mkdirSync(empty);
    assert.throws(() => {
      return readCoverageDumps({ dir: empty });
    }, /no coverage dump/);
  });
});

describe('pr.yml', () => {
  test('a shard dumps where it uploads from, and Server Coverage reads it', () => {
    const [, dumps] = PR.match(
      /COVERAGE_DUMP_DIR: \$\{\{ github\.workspace \}\}\/(\S+)/
    );
    assert.ok(PR.includes(`            ${dumps}\n`), dumps);
    assert.match(
      PR,
      new RegExp(`coverage-shards/\\*/${path.basename(dumps)}\\n`)
    );
    assert.doesNotMatch(PR, /coverage-final\.json/);
  });
});
