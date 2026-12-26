// The coverage of a sharded test run, on disk: one dump per test file. A map of
// every source file per test file would cost Jest's parent more than the tests.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** The sources whose statement, function and branch maps this process wrote. */
const described = new Set();

/** Writes the counters of one test file, and the maps they count once. */
export const writeCoverageDump = ({ dir, coverage }) => {
  const sources = {};
  const counters = {};
  for (const [file, { s, f, b, ...source }] of Object.entries(coverage)) {
    counters[file] = {
      hash: source.hash,
      s: Object.values(s),
      f: Object.values(f),
      b: Object.values(b),
    };
    const key = [dir, file, source.hash].join('\0');
    if (!described.has(key)) {
      described.add(key);
      sources[file] = {
        ...source,
        ids: { s: Object.keys(s), f: Object.keys(f), b: Object.keys(b) },
      };
    }
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, `${randomUUID()}.json`),
    JSON.stringify({ sources, counters })
  );
};

const addCounts = ({ total, counts }) => {
  return total.map((count, index) => {
    return Array.isArray(count)
      ? addCounts({ total: count, counts: counts[index] })
      : count + counts[index];
  });
};

const addFile = ({ totals, file, counts }) => {
  const total = totals.get(file);
  if (!total) {
    totals.set(file, counts);
    return;
  }
  if (total.hash !== counts.hash) {
    throw new Error(`The dumps cover two versions of ${file}`);
  }
  for (const metric of ['s', 'f', 'b']) {
    total[metric] = addCounts({
      total: total[metric],
      counts: counts[metric],
    });
  }
};

const byId = ({ ids, counts }) => {
  return Object.fromEntries(
    ids.map((id, index) => {
      return [id, counts[index]];
    })
  );
};

/** The Istanbul coverage every dump of `dir` adds up to. */
export const readCoverageDumps = ({ dir }) => {
  const names = fs.readdirSync(dir).filter((name) => {
    return name.endsWith('.json');
  });
  if (names.length === 0) {
    throw new Error(`${dir} holds no coverage dump`);
  }
  const sources = new Map();
  const totals = new Map();
  for (const name of names) {
    const dump = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    for (const [file, source] of Object.entries(dump.sources)) {
      sources.set(file, source);
    }
    for (const [file, counts] of Object.entries(dump.counters)) {
      addFile({ totals, file, counts });
    }
  }
  return Object.fromEntries(
    [...totals].map(([file, counts]) => {
      const known = sources.get(file);
      if (!known) throw new Error(`No dump describes ${file}`);
      const { ids, ...source } = known;
      return [
        file,
        {
          ...source,
          s: byId({ ids: ids.s, counts: counts.s }),
          f: byId({ ids: ids.f, counts: counts.f }),
          b: byId({ ids: ids.b, counts: counts.b }),
        },
      ];
    })
  );
};
