import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { writeCoverageDump } from '../../.github/scripts/coverageDump.mjs';

/**
 * `Server Coverage` judges what the shards covered together. The bar and the
 * sources it counts are the script's own, so no Jest config can lower either.
 */

const SCRIPT = path.resolve(
  import.meta.dirname,
  '../../.github/scripts/mergeCoverage.mjs'
);
const SRC = 'packages/server/src';

let root;
before(() => {
  root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'naturali-engine-coverage-'))
  );
});
after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const at = (line) => {
  return { start: { line, column: 0 }, end: { line, column: 9 } };
};

/**
 * `total` of each metric, every one hit but the `missed` ones. A missed line
 * misses its statement; a missed statement shares its line with a hit one.
 */
const fileCoverage = ({ file, total = 100, missed = {} }) => {
  const ids = Array.from({ length: total }, (_, index) => {
    return index;
  });
  const each = (value) => {
    return Object.fromEntries(
      ids.map((id) => {
        return [id, value(id)];
      })
    );
  };
  const { statements = 0, lines = 0, branches = 0, functions = 0 } = missed;
  return {
    path: file,
    statementMap: each((id) => {
      return at(id < statements ? total : id + 1);
    }),
    s: each((id) => {
      return id < statements + lines ? 0 : 1;
    }),
    fnMap: each((id) => {
      return { name: `f${id}`, decl: at(id + 1), loc: at(id + 1) };
    }),
    f: each((id) => {
      return id < functions ? 0 : 1;
    }),
    branchMap: each((id) => {
      return { type: 'if', loc: at(id + 1), locations: [at(id + 1)] };
    }),
    b: each((id) => {
      return [id < branches ? 0 : 1];
    }),
  };
};

let runs = 0;

/**
 * Runs the command over a tree of `sources`, `{ [name]: text }`, and `shards`,
 * each `{ [name]: coverage }`; a name is relative to the server's `src`.
 */
const judge = ({ sources, shards }) => {
  runs += 1;
  const cwd = path.join(root, `run-${runs}`);
  for (const [name, text] of Object.entries(sources)) {
    const file = path.join(cwd, SRC, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  const dirs = shards.map((files, index) => {
    const dir = path.join(cwd, `shard-${index}`);
    const coverage = Object.fromEntries(
      Object.entries(files).map(([name, options]) => {
        const file = path.join(cwd, SRC, name);
        return [file, fileCoverage({ file, ...options })];
      })
    );
    writeCoverageDump({ dir, coverage });
    return dir;
  });
  return spawnSync(process.execPath, [SCRIPT, ...dirs], {
    cwd,
    encoding: 'utf8',
  });
};

const CODE = 'export const a = 1;\n';

describe('the bar over every source', () => {
  for (const { metric, bar } of [
    { metric: 'statements', bar: 97 },
    { metric: 'branches', bar: 90 },
    { metric: 'functions', bar: 100 },
    { metric: 'lines', bar: 98 },
  ]) {
    const judgeAt = (percent) => {
      return judge({
        sources: { 'a.ts': CODE },
        shards: [{ 'a.ts': { missed: { [metric]: 100 - percent } } }],
      });
    };

    test(`${metric} at ${bar}% pass`, () => {
      const { status, stderr } = judgeAt(bar);
      assert.equal(status, 0, stderr);
    });

    test(`${metric} at ${bar - 1}% fail`, () => {
      const { status, stderr } = judgeAt(bar - 1);
      assert.equal(status, 1);
      const failure = `${metric} at ${bar - 1}%, below ${bar}%`;
      assert.deepEqual(stderr.trim().split('\n'), [
        ...(bar === 100 ? [`${SRC}/a.ts: ${failure}`] : []),
        `All sources: ${failure}`,
      ]);
    });
  }

  test('counts what the shards covered together', () => {
    const { status, stderr } = judge({
      sources: { 'a.ts': CODE, 'b.ts': CODE },
      shards: [
        { 'a.ts': {} },
        { 'a.ts': { missed: { lines: 60, functions: 60 } }, 'b.ts': {} },
      ],
    });
    assert.equal(status, 0, stderr);
  });

  test('a covered file of another extension leaves the rest under it', () => {
    const { status, stderr } = judge({
      sources: { 'a.ts': CODE, 'b.tsx': CODE },
      shards: [{ 'a.ts': { missed: { lines: 20 } }, 'b.tsx': {} }],
    });
    assert.equal(status, 1);
    assert.match(stderr, /^All sources: statements at 90%/m);
  });

  test('coverage of a file outside the sources raises nothing', () => {
    const { status, stderr } = judge({
      sources: { 'a.ts': CODE },
      shards: [
        {
          'a.ts': { missed: { lines: 20 } },
          '../tests/helper.ts': { total: 1000 },
        },
      ],
    });
    assert.equal(status, 1);
    assert.match(stderr, /^All sources: statements at 80%/m);
  });
});

describe('the bar over each source', () => {
  test('names the one below it, and no other', () => {
    const { status, stderr } = judge({
      sources: { 'a.ts': CODE, 'b.ts': CODE },
      shards: [
        {
          'a.ts': { total: 1500, missed: { branches: 25 } },
          'b.ts': { missed: { lines: 26, branches: 26 } },
        },
      ],
    });
    assert.equal(status, 1);
    assert.deepEqual(stderr.trim().split('\n'), [
      `${SRC}/b.ts: statements at 74%, below 75%`,
      `${SRC}/b.ts: branches at 74%, below 75%`,
      `${SRC}/b.ts: lines at 74%, below 75%`,
    ]);
  });

  test('names the one holding a function no test runs', () => {
    const { status, stderr } = judge({
      sources: { 'a.ts': CODE, 'b.ts': CODE },
      shards: [{ 'a.ts': {}, 'b.ts': { missed: { functions: 1 } } }],
    });
    assert.equal(status, 1);
    assert.deepEqual(stderr.trim().split('\n'), [
      `${SRC}/b.ts: functions at 99%, below 100%`,
      'All sources: functions at 99.5%, below 100%',
    ]);
  });
});

describe('a source without coverage', () => {
  test('fails, whether no test loads it or the Jest config hides it', () => {
    const { status, stderr } = judge({
      sources: { 'a.ts': CODE, 'lib/b.mjs': CODE, '.lib/.c.ts': CODE },
      shards: [{ 'a.ts': {} }],
    });
    assert.equal(status, 1);
    assert.deepEqual(stderr.trim().split('\n').sort(), [
      `${SRC}/.lib/.c.ts: no coverage`,
      `${SRC}/lib/b.mjs: no coverage`,
    ]);
  });

  test('passes when it holds only types', () => {
    const { status, stderr } = judge({
      sources: {
        'a.ts': CODE,
        'types.ts': [
          '/** The shapes of a run. */',
          '',
          "import type { B } from './a';",
          'export type A = { b: B };',
          '',
        ].join('\n'),
        'globals.d.ts': 'declare const VERSION: string;\n',
      },
      shards: [{ 'a.ts': {} }],
    });
    assert.equal(status, 0, stderr);
  });

  test('passes when the script names its path, as it does an entry point', () => {
    const { status, stderr } = judge({
      sources: { 'a.ts': CODE, 'server.ts': CODE, 'lib/server.ts': CODE },
      shards: [{ 'a.ts': {} }],
    });
    assert.equal(status, 1);
    assert.equal(stderr, `${SRC}/lib/server.ts: no coverage\n`);
  });
});

describe('a run with nothing to judge fails', () => {
  test('with no shard', () => {
    const { status } = judge({ sources: { 'a.ts': CODE }, shards: [] });
    assert.equal(status, 1);
  });

  test('with no source', () => {
    const { status, stderr } = judge({
      sources: { 'notes.md': '' },
      shards: [{ '../tests/helper.ts': {} }],
    });
    assert.equal(status, 1);
    assert.match(stderr, /^All sources: statements at Unknown%/);
  });
});
