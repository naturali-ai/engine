import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

import { stripComments } from './sourceText.mjs';

const packagesDir = fileURLToPath(new URL('../../packages', import.meta.url));
const controlDir = path.join(packagesDir, 'control');

const coreDir = path.join(controlDir, 'src');

const CREDIT = 'Derived from Malha 1.0. Copyright 2026 Ennio Politi Lopes';

const read = (...segments) => {
  return fs.readFileSync(path.join(...segments), 'utf-8');
};

const isImportCall = (node) => {
  return (
    ts.isCallExpression(node) &&
    /^(?:import|require)\b/.test(node.expression.getText())
  );
};

const specifierOf = (node) => {
  if (ts.isImportTypeNode(node)) return node.argument.literal;
  if (isImportCall(node)) return node.arguments[0];
  return node.moduleSpecifier ?? node.moduleReference?.expression;
};

/** Every module a source names, as TypeScript reads it: JSX and JSDoc too. */
const specifiersOf = ({ file, source }) => {
  const found = [];
  const visit = (node) => {
    const named = specifierOf(node);
    if (named && ts.isStringLiteralLike(named)) found.push(named.text);
    ts.forEachChild(node, visit);
    for (const doc of node.jsDoc ?? []) visit(doc);
  };
  visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true));
  return found;
};

/** What would make the same input answer differently, or reach the world. */
const IMPURE =
  /(?<!\bnew )\bDate\b(?!\.(?:parse|UTC)\b)|\bnew Date\b(?!\s*\(\s*[^)\s])|\bTemporal\b|(?<!node:)\bcrypto\b|\bimport\s*\(\s*[^'"`\s]|\bMath\b(?!\.(?!random\b)\w)|\b(?:Intl|WebSocket|setImmediate|AbortSignal|eval|console|process|globalThis|fetch|setTimeout|setInterval|performance)\b/g;

/** The only thing the core takes from `node:crypto`, which also has chance. */
const HASH = /import \{ createHash \} from 'node:crypto';/g;

const VALIDATOR = 'ajv/dist/2020.js';

const coreOffences = ({ file, source }) => {
  const imports = specifiersOf({
    file,
    source: source.replace(HASH, ''),
  }).filter((specifier) => {
    if (!specifier.startsWith('.')) return specifier !== VALIDATOR;
    const target = path.resolve(path.dirname(file), specifier);
    return !target.startsWith(`${coreDir}${path.sep}`);
  });
  const globals = stripComments(source).match(IMPURE) ?? [];
  return [...imports, ...globals];
};

/** What a specifier names on disk: relative, or by the `src/*` alias. */
const targetOf = ({ file, specifier }) => {
  if (specifier.startsWith('.')) {
    return path.resolve(path.dirname(file), specifier);
  }
  const [name] = path.relative(packagesDir, file).split(path.sep);
  return path.resolve(packagesDir, name, specifier);
};

/**
 * Only the public entry: never a file inside the package. */
const hostOffences = ({ file, source }) => {
  return specifiersOf({ file, source }).filter((specifier) => {
    const target = targetOf({ file, specifier });
    return (
      /^@naturali\/control\/./.test(specifier) ||
      /(?:^|\/)packages\/control(?:\/|$)/.test(specifier) ||
      target === controlDir ||
      target.startsWith(`${controlDir}${path.sep}`)
    );
  });
};

/** Every source of the other packages, new ones too, wherever it is. */
const hostSources = (dir) => {
  return execFileSync(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    { cwd: dir, encoding: 'utf-8', maxBuffer: 2 ** 26 }
  )
    .split('\0')
    .filter((entry) => {
      return /\.(?:[cm]?[jt]sx?)$/.test(entry) && !entry.startsWith('control/');
    })
    .map((entry) => {
      return path.join(dir, entry);
    })
    .filter((file) => {
      return fs.existsSync(file);
    });
};

const sourcesUnder = (dir) => {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { recursive: true })
    .filter((entry) => {
      return (
        /\.(?:[cm]?[jt]sx?)$/.test(entry) && !entry.includes('node_modules')
      );
    })
    .map((entry) => {
      return path.join(dir, entry);
    });
};

describe('control core', () => {
  test('the matcher sees a planted import and a planted clock', () => {
    assert.deepEqual(
      coreOffences({
        file: path.join(coreDir, 'index.ts'),
        source: `
        import fs from 'node:fs';
        import { db } from '../../../server/src/db';
        import type { X } from "@naturali/engine-postgresdb";
        import 'dotenv';
        await import('node:net');
        const at = Date.now() + Math.random() + new Date() + new Date + Date();
        await import(name);
        const { now } = Date;
        Temporal.Now.instant();
        crypto.randomUUID();
        const { random } = Math;
        new Intl.DateTimeFormat().format();
        const most = Math.max(1, 2);
        const fine = new Date(Date.parse(text) + 1) - Date.UTC(2026);
        import { digest } from './digest';
        import { db } from '../../server/src/db';
        import { digest } from './kind/../digest';
        import { createHash } from 'node:crypto';
        import { createHash, randomBytes } from 'node:crypto';
      `,
      }),
      [
        'node:fs',
        '../../../server/src/db',
        '@naturali/engine-postgresdb',
        'dotenv',
        'node:net',
        '../../server/src/db',
        'node:crypto',
        'Date',
        'Math',
        'new Date',
        'new Date',
        'Date',
        'import(n',
        'Date',
        'Temporal',
        'crypto',
        'Math',
        'Intl',
      ]
    );
  });

  test('imports only itself, the hash and the schema validator', () => {
    const files = sourcesUnder(coreDir);
    assert.ok(files.length > 0);
    for (const file of files) {
      assert.deepEqual(coreOffences({ file, source: read(file) }), [], file);
    }
  });

  test('has one runtime dependency, in an exact version', () => {
    const manifest = JSON.parse(read(controlDir, 'package.json'));
    assert.deepEqual(manifest.dependencies, { ajv: '8.20.0' });
    assert.equal(manifest.peerDependencies, undefined);
    assert.equal(manifest.optionalDependencies, undefined);
  });
});

describe('control hosts', () => {
  test('the matcher sees a planted import of an inner file', () => {
    assert.deepEqual(
      hostOffences({
        file: path.join(packagesDir, 'server/src/lib/host.tsx'),
        source: `
        import { digest } from '@naturali/control/dist/digest.mjs';
        import { digest } from '../../../control/src/digest';
        import kind from '../../../control/./conformance/kinds/restock.json';
        require.resolve('../../../control//src/digest');
        import { digest } from '@naturali/control';
        import { x } from '../control';
        const label = 'read from ';
        export { digest } from '../../../control/src/label';
        import { digest } from 'src/../../control/src/alias';
        import.defer('../../../control');
        const Files = () => <p>packages/*</p>;
        lazy(() => import('../../../control/src/lazy'));
        import(/* a name */ '../../../control/src/named');
        type T = import('../../../control/src/type').T;
        /** @type {import('../../../control/src/doc').T} */
        const typed = 1;
        /** @import { T } from '../../../control/src/tag' */
        const tagged = 1;
      `,
      }),
      [
        '@naturali/control/dist/digest.mjs',
        '../../../control/src/digest',
        '../../../control/./conformance/kinds/restock.json',
        '../../../control//src/digest',
        '../../../control/src/label',
        'src/../../control/src/alias',
        '../../../control',
        '../../../control/src/lazy',
        '../../../control/src/named',
        '../../../control/src/type',
        '../../../control/src/doc',
        '../../../control/src/tag',
      ]
    );
  });

  test('a source is read whatever its name', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hosts-'));
    try {
      execFileSync('git', ['init', '--quiet'], { cwd: dir });
      for (const name of ['ação.ts', 'with space.ts', 'notes.md']) {
        fs.writeFileSync(path.join(dir, name), '');
      }
      assert.deepEqual(
        hostSources(dir),
        ['ação.ts', 'with space.ts'].map((name) => {
          return path.join(dir, name);
        })
      );
    } finally {
      fs.rmSync(dir, { recursive: true });
    }
  });

  test('import only the public entry', () => {
    const files = hostSources(packagesDir);
    assert.ok(files.length > 0);
    for (const file of files) {
      assert.deepEqual(hostOffences({ file, source: read(file) }), [], file);
    }
  });
});

describe('control authorship', () => {
  test('the packed package carries the credit', () => {
    const [{ files }] = JSON.parse(
      execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
        cwd: controlDir,
        encoding: 'utf-8',
      })
    );
    assert.ok(
      files.some((file) => {
        return file.path === 'NOTICE';
      })
    );
    assert.ok(read(controlDir, 'NOTICE').includes(CREDIT));
    assert.ok(read(packagesDir, '../NOTICE').includes(CREDIT));
    assert.equal(
      JSON.parse(read(controlDir, 'package.json')).author,
      'Ennio Politi Lopes'
    );
  });
});
