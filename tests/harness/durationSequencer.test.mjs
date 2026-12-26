import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import { durationsFromReports } from '../../packages/server/scripts/updateTestDurations.mjs';
import {
  DURATIONS_FILE,
  partition,
} from '../../packages/server/tests/unit/durationSequencer.mjs';

const ROOT = path.resolve(import.meta.dirname, '../..');
const SERVER = path.join(ROOT, 'packages/server');

const testFiles = () => {
  return fs
    .readdirSync(path.join(SERVER, 'tests/unit/tests'), {
      recursive: true,
    })
    .filter((file) => {
      return file.endsWith('.test.ts');
    })
    .map((file) => {
      return `tests/unit/tests/${file.split(path.sep).join('/')}`;
    });
};

const durations = JSON.parse(fs.readFileSync(DURATIONS_FILE, 'utf8'));

/** The matrix has to be exactly 1..n: a repeated index leaves a shard unrun. */
const shardCountOf = ({ workflow }) => {
  const job = workflow.slice(workflow.indexOf('\n  server-tests:\n'));
  const [, list] = job.match(/\n {8}shard: \[([\d, ]+)\]\n/);
  const shards = list.split(',').map(Number);
  assert.deepEqual(
    shards,
    shards.map((_, index) => {
      return index + 1;
    })
  );
  return shards.length;
};

/** The shard count of the `server-tests` matrix in `pr.yml`. */
const serverShardCount = () => {
  return shardCountOf({
    workflow: fs.readFileSync(
      path.resolve(import.meta.dirname, '../../.github/workflows/pr.yml'),
      'utf8'
    ),
  });
};

describe('partition', () => {
  test('puts every file in exactly one shard', () => {
    const keys = [...testFiles(), 'tests/unit/tests/rest/unrecorded.test.ts'];
    const shards = partition({ keys, durations, shardCount: 6 });
    const assigned = shards.flatMap((shard) => {
      return shard.keys;
    });
    assert.equal(assigned.length, keys.length);
    assert.deepEqual([...assigned].sort(), [...keys].sort());
  });

  test('is the same whatever order the files arrive in', () => {
    const keys = testFiles();
    const first = partition({ keys, durations, shardCount: 4 });
    const second = partition({
      keys: [...keys].reverse(),
      durations,
      shardCount: 4,
    });
    assert.deepEqual(first, second);
  });

  test('pr.yml runs the server suite on 6 shards', () => {
    assert.equal(serverShardCount(), 6);
  });

  test('a matrix that repeats or skips a shard is refused', () => {
    for (const list of ['1, 2, 3, 4, 5, 5', '1, 2, 4', '2, 3']) {
      const workflow = `\n  server-tests:\n        shard: [${list}]\n`;
      assert.throws(() => {
        return shardCountOf({ workflow });
      });
    }
    const workflow = '\n  server-tests:\n        shard: [1, 2, 3]\n';
    assert.equal(shardCountOf({ workflow }), 3);
  });

  test("keeps pr.yml's shards within 5% of their mean", () => {
    const shards = partition({
      keys: testFiles(),
      durations,
      shardCount: serverShardCount(),
    });
    const totals = shards.map((shard) => {
      return shard.total;
    });
    const mean =
      totals.reduce((sum, total) => {
        return sum + total;
      }, 0) / totals.length;
    for (const total of totals) {
      assert.ok(Math.abs(total - mean) / mean < 0.05, `${total} vs ${mean}`);
    }
  });

  test('weighs an unrecorded file as the median', () => {
    const shards = partition({
      keys: ['a', 'b', 'c', 'd', 'new'],
      durations: { a: 10, b: 4, c: 1, d: 2 },
      shardCount: 2,
    });
    assert.deepEqual(
      shards.map((shard) => {
        return shard.keys;
      }),
      [['a'], ['b', 'new', 'd', 'c']]
    );
  });
});

describe('testDurations.json', () => {
  test('its keys name the test files of this checkout', () => {
    // A key that names no file weighs nothing, so a whole file of them still
    // balances shards perfectly: only the keys themselves show it.
    const files = new Set(testFiles());
    const keys = Object.keys(durations);
    const found = keys.filter((key) => {
      return files.has(key);
    });
    assert.ok(
      found.length >= keys.length * 0.9,
      `${found.length}/${keys.length}`
    );
  });
});

describe('durationsFromReports', () => {
  test('keys each file by its path from the package, in seconds', () => {
    const name = path.join(SERVER, 'tests/unit/tests/rest/agents.test.ts');
    assert.deepEqual(
      durationsFromReports({
        reports: [
          { testResults: [{ name, startTime: 1000, endTime: 13_340 }] },
        ],
      }),
      { 'tests/unit/tests/rest/agents.test.ts': 12.3 }
    );
  });

  test('keys a report from another machine by its path from the package', () => {
    assert.deepEqual(
      durationsFromReports({
        reports: [
          {
            testResults: [
              {
                name: '/home/runner/work/naturali-engine/naturali-engine/packages/server/tests/unit/tests/rest/agents.test.ts',
                startTime: 0,
                endTime: 2000,
              },
            ],
          },
        ],
      }),
      { 'tests/unit/tests/rest/agents.test.ts': 2 }
    );
  });
});

describe('durationsFromReports, over what a run adds to a file', () => {
  // A worker's first file also loads every module the later ones reuse.
  test('does not record the start of a worker as its first file', () => {
    const file = ({ name, start, end, tests }) => {
      return {
        name: `/x/packages/server/${name}`,
        startTime: start * 1000,
        endTime: end * 1000,
        assertionResults: [{ duration: tests * 1000 }],
      };
    };
    assert.deepEqual(
      durationsFromReports({
        reports: [
          {
            testResults: [
              file({ name: 'first', start: 0, end: 100, tests: 20 }),
              file({ name: 'b', start: 100, end: 110, tests: 6 }),
              file({ name: 'c', start: 110, end: 120, tests: 6 }),
            ],
          },
        ],
      }),
      { first: 24, b: 10, c: 10 }
    );
  });

  test('records the median of several runs, whatever runner each drew', () => {
    const report = (seconds) => {
      let clock = 0;
      return {
        testResults: Object.entries(seconds).map(([name, duration]) => {
          const startTime = clock;
          clock += duration * 1000;
          return {
            name: `/x/packages/server/${name}`,
            startTime,
            endTime: clock,
            assertionResults: [{ duration: duration * 1000 }],
          };
        }),
      };
    };
    assert.deepEqual(
      durationsFromReports({
        reports: [
          report({ a: 1, b: 2, c: 4 }),
          report({ a: 1, b: 2, c: 4 }),
          // A runner half as fast, where `c` also stalled.
          report({ a: 2, b: 4, c: 40 }),
        ],
      }),
      { a: 1, b: 2, c: 4 }
    );
  });
});

// From two up: "one shard" names a slice, not how many there are.
const COUNT = String.raw`(?<![\w./-])(?:[2-9]|1\d|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)`;
const NAMED_COUNTS = [
  String.raw`--shard[= ](?:\d+|[a-z])/\d+`,
  String.raw`${COUNT}[- ](?:(?:server|test|jest|ci)[- ])*shards?\b`,
  String.raw`${COUNT}[- ]ways?[- ](?:\w+[- ]){0,2}?(?:shard|matrix|split)`,
  String.raw`\bshard\w*[- ](?:\w+[- ]){0,2}?${COUNT}[- ]ways?\b`,
].map((source) => {
  return new RegExp(source, 'i');
});

/** Markdown is all prose; in code and YAML only the comments are. */
const proseOf = ({ file, text }) => {
  const prose = /\.mdx?$/.test(file)
    ? text.split('\n')
    : text.split('\n').map((line) => {
        return line.match(
          /(?:^\s*(?:\/\*+|\*|\/\/|#)|\s(?:\/\/|#)\s)(.*)/
        )?.[1];
      });
  return prose.join(' ').replace(/\s+/g, ' ');
};

const namedShardCount = ({ file, text }) => {
  const prose = proseOf({ file, text });
  return NAMED_COUNTS.map((pattern) => {
    return prose.match(pattern)?.[0];
  }).find(Boolean);
};

// pr.yml owns the count, this file checks it, a changelog records it.
const MAY_NAME_THE_COUNT = [
  '.github/workflows/pr.yml',
  'tests/harness/durationSequencer.test.mjs',
];

describe('the server shard count', () => {
  test('is recognised however a text words it', () => {
    for (const [file, text] of [
      ['a.md', 'CI runs the full suite as a 4-way shard matrix'],
      ['a.md', 'runs on six\nshards'],
      ['a.md', 'a 6-shard matrix'],
      ['a.md', 'the suite is sharded six ways'],
      ['a.ts', ' * `pr.yml` runs the config on 4\n * server shards.'],
      ['a.ts', 'run(); // shards run with `--shard=N/6`'],
      ['a.yml', '  # split across 6 test shards'],
    ]) {
      assert.ok(namedShardCount({ file, text }), text);
    }
  });

  test('is not read into other numbers', () => {
    for (const [file, text] of [
      ['a.md', 'Fixing a violation is a two-way decision'],
      ['a.md', 'each shard is scaled; 3 or more runs; one shard'],
      ['a.md', 'pgvector 0.8 shards'],
      ['a.ts', 'assert.match(stdout, /2 shards: 2 files/);'],
      ['a.yml', '  shard: [1, 2]'],
    ]) {
      assert.equal(namedShardCount({ file, text }), undefined, text);
    }
  });

  test('is named by no tracked text outside pr.yml', () => {
    const files = execFileSync('git', ['ls-files', '-z'], {
      cwd: ROOT,
      encoding: 'utf8',
    })
      .split('\0')
      .filter((file) => {
        return (
          /(\.(mdx?|[cm]?[jt]sx?|ya?ml|sh)|Dockerfile)$/.test(file) &&
          !file.endsWith('CHANGELOG.md') &&
          !MAY_NAME_THE_COUNT.includes(file) &&
          fs.existsSync(path.join(ROOT, file))
        );
      });
    const named = files.flatMap((file) => {
      const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
      const found = namedShardCount({ file, text });
      return found ? [`${file}: ${found}`] : [];
    });
    assert.deepEqual(named, []);
  });
});
