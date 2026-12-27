import { existsSync, globSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { stripComments } from './sourceText.mjs';

/** Which repository files the code of a workspace package reads. */

const ROOT = new URL('../..', import.meta.url).pathname;
const read = (file) => {
  return readFileSync(join(ROOT, file), 'utf-8');
};

const packageOf = (file) => {
  return file.split('/').slice(0, 2).join('/');
};
export const isDirectory = (path) => {
  return (
    existsSync(join(ROOT, path)) && statSync(join(ROOT, path)).isDirectory()
  );
};
const memo = (compute) => {
  const answers = new Map();
  return (key) => {
    if (!answers.has(key)) answers.set(key, compute(key));
    return answers.get(key);
  };
};
// The scanner is slow over every file, and most import and name nothing.
const codeOf = memo((file) => {
  const source = read(file);
  return /['"`]\.|src\/|packages\//.test(source) ? stripComments(source) : '';
});
/** The file at `path`, spelled with or without its extension. */
const resolveFile = (path) => {
  return [path, `${path}.ts`, `${path}.tsx`, `${path}/index.ts`].find(
    (name) => {
      return existsSync(join(ROOT, name)) && !isDirectory(name);
    }
  );
};
/** The repository file an import in `file` names, or none for a package. */
const resolveImport = ({ file, target }) => {
  return resolveFile(
    target.startsWith('src/')
      ? join(packageOf(file), target)
      : join(dirname(file), target)
  );
};
const importsOf = memo((file) => {
  // The scanner never ends on a stylesheet, and data imports nothing.
  if (!/\.(ts|tsx|mts|mjs|js|cjs)$/.test(file)) return [];
  return [
    ...codeOf(file).matchAll(
      /(?:from|import|require\()\s*\(?\s*'(\.[^']+|src\/[^']+)'/g
    ),
  ].flatMap(([, target]) => {
    return resolveImport({ file, target }) ?? [];
  });
});
/** What the compiler reads for a module: its declarations, when it has them. */
const declarationsOf = (path) => {
  const declarations = path.replace(/\.mjs$/, '.d.mts');
  return existsSync(join(ROOT, declarations)) ? declarations : path;
};
/** The files, and every local module they reach by import, each read `as`. */
const modulesFrom = (
  files,
  as = (path) => {
    return path;
  }
) => {
  const seen = new Set(files);
  for (const file of seen) {
    for (const module of importsOf(file)) seen.add(as(module));
  }
  return [...seen];
};
/** The paths `file` spells out: from its directory, or from the root. */
export const pathsIn = memo((file) => {
  // `'..', '..', 'x'` reads what `'../../x'` does.
  const code = codeOf(file).replace(/\.\.(['"])\s*,\s*\1(?=[\w.])/g, '../');
  const literals = [
    ...code.matchAll(/['"`]((?:\.\.\/|packages\/)[^'"`\n]*)/g),
  ].filter(([, literal]) => {
    // Elsewhere a `packages/` string names nothing on disk.
    return literal.startsWith('../') || /\bREPO_ROOT\b/.test(code);
  });
  return literals.map(([, literal]) => {
    const path = literal.split('${')[0];
    const from = path.startsWith('packages/') ? '.' : dirname(file);
    const target = join(from, path).replace(/\/$/, '');
    return resolveFile(target) ?? target;
  });
});

export const PACKAGES = globSync('packages/*/package.json', { cwd: ROOT }).map(
  (file) => {
    const json = JSON.parse(read(file));
    const dependencies = Object.entries({
      ...json.dependencies,
      ...json.devDependencies,
    })
      .filter(([, version]) => {
        return version.startsWith('workspace:');
      })
      .map(([name]) => {
        return name;
      });
    return { dir: dirname(file), ...json, dependencies };
  }
);
export const packageNamed = (name) => {
  return PACKAGES.find((pkg) => {
    return pkg.name === name;
  });
};
const CODE =
  'packages/*/{*,{src,scripts,tests,cli,typetests}/**/*}.{ts,tsx,mjs,js,cjs}';
export const CODE_FILES = globSync(CODE, { cwd: ROOT }).filter((file) => {
  return !/\/(node_modules|dist|build|generated)\//.test(file);
});
const isTestFile = (file) => {
  return /\/tests\/|\.test\./.test(file);
};
/**
 * What each file of a package reads outside it, and the tasks that read it. A
 * test's path is read when it runs, so only its imports reach the typecheck.
 */
export const outsideReads = (pkg) => {
  const files = CODE_FILES.filter((file) => {
    return file.startsWith(`${pkg.dir}/`);
  });
  const reads = [];
  const add = ({ paths, tasks }) => {
    for (const path of paths) {
      if (path.startsWith(`${pkg.dir}/`)) continue;
      for (const task of tasks) {
        if (task in pkg.scripts) reads.push({ task, path });
      }
    }
  };
  const sources = files.filter((file) => {
    return !isTestFile(file);
  });
  const tests = files.filter(isTestFile);
  const typed = tests.filter((file) => {
    return /\.tsx?$/.test(file);
  });
  const all = ['build', 'typecheck', 'test'];
  add({ paths: modulesFrom(sources), tasks: all });
  add({ paths: sources.flatMap(pathsIn), tasks: all });
  add({ paths: modulesFrom(typed, declarationsOf), tasks: ['typecheck'] });
  add({ paths: modulesFrom(tests), tasks: ['test'] });
  add({ paths: tests.flatMap(pathsIn), tasks: ['test'] });
  return reads;
};
/** A base other paths are joined to, which are then checked themselves. */
export const isAncestor = ({ path, dir }) => {
  return path === '.' || `${dir}/`.startsWith(`${path}/`);
};
