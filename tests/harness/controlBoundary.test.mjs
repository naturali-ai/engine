import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';
import { parseSource, ts } from './typescript.mjs';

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

/**
 * Every module a source names, as TypeScript reads it: JSX and JSDoc too. One
 * that it computes is named so, which no list allows.
 */
const specifiersOf = ({ file, source }) => {
  const found = [];
  const visit = (node) => {
    const named = specifierOf(node);
    if (named) {
      found.push(
        ts.isStringLiteralLikeNode(named)
          ? named.text
          : `computed: ${named.getText()}`
      );
    }
    node.forEachChild(visit);
    for (const doc of node.jsDoc ?? []) visit(doc);
  };
  visit(parseSource({ file, source }));
  return found;
};

/** What would make the same input answer differently, or reach the world. */
const IMPURE =
  /(?<!\bnew )\bDate\b(?!\.(?:parse|UTC)\b)|\bnew Date\b(?!\s*\((?![^()]*,)\s*[^)\s])|\bTemporal\b|(?<!node:)\bcrypto\b|\bimport\s*\(\s*[^'"`\s]|\bMath\b(?!\.(?!random\b)\w)|\b(?:Intl|WebSocket|setImmediate|AbortSignal|eval|console|process|globalThis|fetch|setTimeout|setInterval|performance|queueMicrotask|localeCompare|toLocale\w*|get(?:Date|Day|FullYear|Month|Hours|Minutes|Seconds|TimezoneOffset))\b/g;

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

/** Only the server, by the public entry: never a file inside the package. */
const hostOffences = ({ file, source }) => {
  // Each name below has the word, and to parse every source takes seconds.
  if (!source.includes('control')) return [];
  const isServer = file.startsWith(path.join(packagesDir, 'server/'));
  return specifiersOf({ file, source }).filter((specifier) => {
    const target = targetOf({ file, specifier });
    return (
      (specifier === '@naturali/control' && !isServer) ||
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
        import 'dotenv'; await import('node:net');
        const at = Date.now() + Math.random() + new Date() + new Date + Date();
        await import(name); const { now } = Date;
        Temporal.Now.instant() + crypto.randomUUID() + Math['random']();
        new Intl.DateTimeFormat().format();
        const fine = new Date(Date.parse(text) + 1) - Math.max(1, Date.UTC(1));
        new Date(2026, 0).getHours() + left.localeCompare(right.toLocaleString());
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
        'computed: name',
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
        'new Date',
        'getHours',
        'localeCompare',
        'toLocaleString',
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
    assert.deepEqual(Object.keys(manifest.dependencies), ['ajv']);
    assert.match(manifest.dependencies.ajv, /^\d+\.\d+\.\d+$/);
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

  test('the matcher sees another package that decides', () => {
    const source = `import { step } from '@naturali/control';`;
    const file = path.join(packagesDir, 'cli/src/decide.ts');
    assert.deepEqual(hostOffences({ file, source }), ['@naturali/control']);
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

  test('are the server alone, by the public entry', () => {
    const files = hostSources(packagesDir);
    assert.ok(files.length > 0);
    for (const file of files) {
      assert.deepEqual(hostOffences({ file, source: read(file) }), [], file);
    }
  });
});

const serverDir = path.join(packagesDir, 'server/src');

const SUPERVISION =
  /^(?:lib|rest\/v1)\/(?:supervision|observation|actionStop|legalHold)\w*$/;

/**
 * What they take besides each other, by what for. A supervision only decides, so
 * a module that starts work or asks a model is never added here.
 */
const PLUMBING = new Set([
  // What decides, and the salts of its records.
  '@naturali/control',
  'node:crypto',
  // The tables, their locks, and one transaction for each write.
  '@naturali/engine-postgresdb',
  '@ttoss/postgresdb',
  'db',
  'lib/advisoryLocks',
  'lib/databaseErrorCode',
  'lib/databaseTime',
  'lib/dbTransaction',
  'lib/idempotencyClaim',
  'lib/modelIncludes',
  'lib/projectHold',
  'lib/uniqueViolation',
  'node:util',
  // Coming back for a supervision that somebody else decides.
  'node:timers/promises',
  // What the clock runs on. It takes any function and knows no kind of work.
  'lib/scheduler',
  'lib/turns',
  'lib/withTimeout',
  // Saying what was decided or observed. Whoever subscribes starts the work.
  'lib/eventBus',
  // Refusals and logs.
  'debug',
  'errors',
  'lib/loggableError',
  'lib/validationProblems',
  // Who asks, and what they reach.
  'Context',
  'lib/identifiedPrincipal',
  'lib/principals',
  'lib/projectScope',
  'lib/srnNames',
  'rest/v1/helpers',
  'rest/v1/resourceAccess',
  // Reading a request and writing its answer.
  '@ttoss/http-server',
  'lib/jsonLogicTime',
  'lib/pagination',
  'lib/timeRange',
  'rest/v1/idempotencyKey',
  'rest/v1/listScope',
  'rest/v1/ndjsonResponse',
  'rest/v1/queryParams',
]);

/** Who serves the routes, who starts and stops the clock, and who deploys. */
const SUPERVISION_USERS = [
  'lib/backgroundStop',
  'lib/formation-modules/supervisionKindsFormationModule',
  'lib/formation-modules/supervisionsFormationModule',
  'rest/v1/index',
  'server',
];

/** Who says who a caller is, in the words of the core. */
const CONTROL_USERS = ['lib/identifiedPrincipal'];

/** What a module of the server names, as a path from its `src`. */
const serverModules = ({ entry, source }) => {
  const file = path.join(serverDir, `${entry}.ts`);
  return specifiersOf({ file, source }).map((specifier) => {
    const isLocal = /^(?:\.|src\/)/.test(specifier);
    if (!isLocal) return specifier;
    return path.relative(serverDir, targetOf({ file, specifier }));
  });
};

const among = ({ names, pattern }) => {
  return names.filter((name) => {
    return pattern.test(name);
  });
};

const beyond = (names) => {
  return names.filter((name) => {
    return !SUPERVISION.test(name) && !PLUMBING.has(name);
  });
};

describe('supervisions in the server', () => {
  const modules = hostSources(serverDir).map((file) => {
    const entry = path.relative(serverDir, file).replace(/\.ts$/, '');
    return { entry, names: serverModules({ entry, source: read(file) }) };
  });

  test('the matcher sees a planted import of each side', () => {
    const names = serverModules({
      entry: 'lib/tasksDispatch',
      source: `
        import type { Kind } from './supervisions';
        import { recordObservation } from 'src/lib/observationWrite';
        await import('../lib/actionStops');
        import { cap } from './citations';
        import { createTask } from './tasks';
        import { start } from './workflowsFireOn';
        import { agent } from '../rest/v1/agents';
        export { run } from './orchestrationRunLoop';
        import { generateText } from 'ai';
        import { openai } from '@ai-sdk/openai';
        import { modelOf } from './modelRoutes';
        await import(debug);
      `,
    });
    assert.deepEqual(among({ names, pattern: SUPERVISION }), [
      'lib/supervisions',
      'lib/observationWrite',
      'lib/actionStops',
    ]);
    assert.deepEqual(beyond(names), [
      'lib/citations',
      'lib/tasks',
      'lib/workflowsFireOn',
      'rest/v1/agents',
      'lib/orchestrationRunLoop',
      'ai',
      '@ai-sdk/openai',
      'lib/modelRoutes',
      'computed: debug',
    ]);
  });

  /** Who else names a module that matches. */
  const usersOf = (pattern) => {
    const users = modules.filter(({ entry, names }) => {
      return !SUPERVISION.test(entry) && among({ names, pattern }).length > 0;
    });
    return users.map(({ entry }) => {
      return entry;
    });
  };

  test('nothing depends on them but their routes, their clock and a deploy', () => {
    assert.deepEqual(usersOf(SUPERVISION).sort(), SUPERVISION_USERS);
  });

  test('nobody else decides by the core', () => {
    assert.deepEqual(usersOf(/^@naturali\/control$/).sort(), CONTROL_USERS);
  });

  test('they start no work and ask no model', () => {
    const own = modules.filter(({ entry }) => {
      return SUPERVISION.test(entry);
    });
    assert.ok(own.length > 0);
    for (const { entry, names } of own) {
      assert.deepEqual(beyond(names), [], entry);
    }
    const taken = new Set(
      own.flatMap(({ names }) => {
        return names;
      })
    );
    // One that nobody takes would let its next user in unseen.
    assert.deepEqual([...PLUMBING.difference(taken)], []);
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
