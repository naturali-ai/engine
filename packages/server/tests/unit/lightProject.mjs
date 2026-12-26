// Which test files run in the `light` Jest project: those whose imports never
// reach the app, the database or a model, so they need no database of their own.
import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';

const UNIT = path.dirname(url.fileURLToPath(import.meta.url));
const SERVER = path.resolve(UNIT, '../..');

/** The app loads every route and model; `db.ts` connects to the database. */
const DATABASE_FILES = ['src/app.ts', 'src/db.ts'].map((file) => {
  return path.join(SERVER, file);
});

/** The models, and the driver every connection goes through. */
const DATABASE_PACKAGE = /^(?:pg|@naturali\/engine-postgresdb)(?:\/|$)/;

/** Whether `specifier`, resolved to `file` when it is ours, needs the database. */
export const isDatabaseModule = ({ specifier, file }) => {
  return DATABASE_FILES.includes(file) || DATABASE_PACKAGE.test(specifier);
};

const TYPE_ONLY =
  /^\s*(?:import|export)\s+type\s[^'"]*?from\s*['"][^'"]+['"]/gm;

// The first argument of any call counts (`import()`, `jest.mock`,
// `requireActual<T>`): a path read as a module only leaves a file in `database`.
const SPECIFIER =
  /(?:\bfrom|\bimport|\()\s*(['"`])((?:src\/|tests\/|\.{1,2}\/|@[\w.-]+\/|pg\b)[^'"`\n]*)\1/g;

export const moduleSpecifiers = ({ source }) => {
  return [...source.replace(TYPE_ONLY, '').matchAll(SPECIFIER)].map((match) => {
    return match[2];
  });
};

const isFile = (file) => {
  return fs.statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
};

const resolveOwn = ({ from, specifier }) => {
  const base = specifier.startsWith('.')
    ? path.resolve(path.dirname(from), specifier)
    : /^(?:src|tests)\//.test(specifier)
      ? path.join(SERVER, specifier)
      : undefined;
  if (!base) return undefined;
  return [
    base,
    `${base}.ts`,
    `${base}.mjs`,
    path.join(base, 'index.ts'),
    base.replace(/\.js$/, '.ts'),
  ].find((file) => {
    return /\.[cm]?[jt]s$/.test(file) && isFile(file);
  });
};

/**
 * A lookup of the import chain from a file to the database, or `undefined`
 * when it never gets there. Files it has read are not read again.
 */
export const createDatabasePath = () => {
  const imports = new Map();

  const importsOf = (file) => {
    const known = imports.get(file);
    if (known) return known;
    const found = moduleSpecifiers({
      source: fs.readFileSync(file, 'utf8'),
    }).map((specifier) => {
      return { specifier, file: resolveOwn({ from: file, specifier }) };
    });
    imports.set(file, found);
    return found;
  };

  return ({ file }) => {
    const importer = new Map([[file, undefined]]);
    const chainTo = (last) => {
      const chain = [];
      for (let at = last; at; at = importer.get(at)) chain.unshift(at);
      return chain.map((step) => {
        return path.relative(SERVER, step);
      });
    };
    for (const current of importer.keys()) {
      for (const next of importsOf(current)) {
        if (isDatabaseModule(next)) {
          return [...chainTo(current), next.specifier];
        }
        if (next.file && !importer.has(next.file)) {
          importer.set(next.file, current);
        }
      }
    }
    return undefined;
  };
};

/** Jest's naming rule, over the tree its `roots` covers. */
export const listTestFiles = () => {
  return fs
    .readdirSync(UNIT, { recursive: true })
    .filter((file) => {
      return /\.(?:test|spec)\.[jt]sx?$/.test(file);
    })
    .map((file) => {
      return path.join(UNIT, file);
    })
    .sort();
};

/** The test files that need no database. Jest finds every other one itself. */
export const lightTestFiles = () => {
  const databasePath = createDatabasePath();
  return listTestFiles().filter((file) => {
    return !databasePath({ file });
  });
};
