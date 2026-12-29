import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import jestConfig, {
  database,
  light,
} from '../../packages/server/tests/unit/jest.config.ts';
import { createDatabasePath } from '../../packages/server/tests/unit/lightProject.mjs';
import * as lightResolver from '../../packages/server/tests/unit/lightResolver.mjs';
import transformer from '../../packages/server/tests/unit/transformer.mjs';

/**
 * A server test file that reaches neither the app, the database nor a model
 * runs in the `light` Jest project, with no database of its own. What it
 * imports decides, and `lightResolver.mjs` refuses what the imports hide.
 */

const ROOT = path.resolve(import.meta.dirname, '../..');
const SERVER = path.join(ROOT, 'packages/server');
const UNIT = path.join(SERVER, 'tests/unit');

const project = (name) => {
  const found = jestConfig.projects?.find(({ displayName }) => {
    return displayName === name;
  });
  assert.ok(found, `the server Jest config has no \`${name}\` project`);
  return found;
};

const lightFiles = () => {
  return project('light').testMatch.map((pattern) => {
    return pattern.replace('<rootDir>', UNIT);
  });
};

/** Jest's own naming rule, read from the disk and from nothing in the config. */
const testFilesOnDisk = () => {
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

/** What each project runs: over both at once, Jest lists a repeated file once. */
const listedByJest = () => {
  return ['light', 'database']
    .flatMap((name) => {
      return JSON.parse(
        execFileSync(
          'pnpm',
          [
            'exec',
            'jest',
            '--config=tests/unit/jest.config.ts',
            `--selectProjects=${name}`,
            '--listTests',
            '--json',
          ],
          { cwd: SERVER, encoding: 'utf8' }
        )
      );
    })
    .sort();
};

describe('the projects of the server Jest config', () => {
  test('run every test file on the disk once', () => {
    assert.deepEqual(listedByJest(), testFilesOnDisk());
  });

  test('a light file never reaches the app, the database or a model', () => {
    const databasePath = createDatabasePath();
    const reaching = lightFiles().flatMap((file) => {
      return databasePath({ file })?.join(' → ') ?? [];
    });
    assert.deepEqual(reaching, []);
  });

  test('a file that reaches none of them is light', () => {
    const databasePath = createDatabasePath();
    const light = new Set(lightFiles());
    const leftBehind = testFilesOnDisk().filter((file) => {
      return !light.has(file) && !databasePath({ file });
    });
    assert.deepEqual(leftBehind, []);
  });

  test('the setups the mutation run borrows choose no files', () => {
    for (const setup of [database, light]) {
      assert.equal(setup.testMatch, undefined, setup.displayName);
      assert.equal(setup.testPathIgnorePatterns, undefined, setup.displayName);
    }
  });

  test('only the database project sets a database up', () => {
    const light = JSON.stringify(project('light'));
    assert.doesNotMatch(light, /globalSetup|setupTestsAfterEnv/);
    assert.equal(project('database').globalSetup, '<rootDir>/globalSetup.ts');
    assert.equal(project('light').resolver, '<rootDir>/lightResolver.mjs');
  });
});

describe('every command that runs the server suite', () => {
  // `--projects <dir>` replaces the projects the config itself declares.
  for (const file of [
    '.github/workflows/pr.yml',
    '.github/workflows/warm-caches.yml',
    'packages/server/package.json',
    'packages/server/scripts/checkTestHeap.mjs',
  ]) {
    test(`${file} names the config, never a project directory`, () => {
      const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
      assert.match(source, /--config'?,?\s*'?tests\/unit\/jest\.config\.ts/);
      assert.doesNotMatch(source, /--projects'?,?\s*'?tests\/unit/);
    });
  }
});

describe('what counts as reaching the database', () => {
  let dir;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'naturali-engine-light-'));
    fs.writeFileSync(
      path.join(dir, 'reexport.ts'),
      "export { app } from 'src/app';\n"
    );
  });
  after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const reaches = (source) => {
    const file = path.join(dir, 'sample.test.ts');
    fs.writeFileSync(file, source);
    return createDatabasePath()({ file }) !== undefined;
  };

  for (const [name, source] of Object.entries({
    'the app': "import { app } from 'src/app';",
    'the database module': "import { db } from 'src/db';",
    'a model': "import { models } from '@naturali/engine-postgresdb';",
    'the driver': "import { Client } from 'pg';",
    'a re-export of the app': "import { app } from './reexport';",
    'an import over several lines': "import {\n  app,\n} from './reexport';",
    'a dynamic import': "const load = () => import('src/app');",
    'a typed requireActual':
      "jest.requireActual<{\n  db: unknown;\n}>(\n  'src/db'\n);",
    'a mock of the database': "jest.mock('src/db');",
    'the setup of the database project':
      "import { sequelize } from 'tests/unit/setupTestsAfterEnv';",
  })) {
    test(`${name} does`, () => {
      assert.equal(reaches(source), true);
    });
  }

  for (const [name, source] of Object.entries({
    'a type of a model':
      "import type { Actor } from '@naturali/engine-postgresdb';",
    'a path a file is read from': "join(__dirname, 'src/app.ts');",
    'a module that never reaches it':
      "import { retryTransient } from 'src/lib/transientRetry';",
  })) {
    test(`${name} does not`, () => {
      assert.equal(reaches(source), false);
    });
  }
});

describe('lightResolver', () => {
  const resolve = (specifier, resolved) => {
    return lightResolver.sync(specifier, {
      defaultResolver: () => {
        return resolved;
      },
    });
  };

  test('answers a module that throws for the app, the database or a model', () => {
    for (const [specifier, resolved] of [
      ['../../../src/app', path.join(SERVER, 'src/app.ts')],
      ['./db', path.join(SERVER, 'src/db.ts')],
      ['@naturali/engine-postgresdb', '/x/dist/index.cjs'],
      ['pg', '/x/node_modules/pg/lib/index.js'],
    ]) {
      assert.equal(
        resolve(specifier, resolved),
        path.join(UNIT, 'databaseRefused.cjs')
      );
    }
  });

  test('leaves any other module to Jest', () => {
    const file = path.join(SERVER, 'src/lib/chunking.ts');
    assert.equal(resolve('src/lib/chunking', file), file);
  });
});

describe('the transform cache', () => {
  test('does not start over when a test file joins or changes project', () => {
    const key = (testMatch) => {
      // A directory with no Babel config: its plugins resolve only under Jest.
      const root = os.tmpdir();
      const config = { ...project('database'), rootDir: root, cwd: root };
      return transformer.createTransformer().getCacheKey('a', `${root}/a.ts`, {
        config,
        configString: JSON.stringify({ ...config, testMatch }),
        instrument: false,
        transformerConfig: {},
      });
    };
    assert.equal(key(['a']), key(['a', 'b']));
  });

  test('is keyed so in both projects', () => {
    for (const name of ['light', 'database']) {
      assert.deepEqual(
        new Set(Object.values(project(name).transform)),
        new Set(['<rootDir>/transformer.mjs'])
      );
    }
  });
});
