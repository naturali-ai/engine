import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { IAM_REGISTRATIONS_CONFIG_ENV } from 'src/lib/iamRegistrations';
import {
  findPlaybookExecutorType,
  initPlaybookExecutorTypes,
  isPlaybookExecutorType,
  parsePlaybookExecutorTypes,
  registerPlaybookExecutorTypes,
} from 'src/lib/playbookExecutorTypes';

// Parsed once at boot, where every rejection is a hard failure: a `lib/` test
// per the keep-list rule.

const ENV = { EXECUTOR_SECRET: 'executor-signing-secret' };

const HANDLER = {
  url: 'https://gateway.example.com/executors/resolve',
  secret_env: 'EXECUTOR_SECRET',
};

const parse = (types: unknown) => {
  return parsePlaybookExecutorTypes({
    config: { playbook_executor_types: types },
    source: 'cfg',
    env: ENV,
  });
};

describe('parsePlaybookExecutorTypes', () => {
  test('reads each type with its handler', () => {
    expect(parse([{ name: 'expert', handler: HANDLER }])).toEqual([
      {
        name: 'expert',
        handler: {
          url: HANDLER.url,
          secret: ENV.EXECUTOR_SECRET,
          timeoutMs: 30000,
        },
      },
    ]);
  });

  test('a file without `playbook_executor_types` registers none', () => {
    expect(
      parsePlaybookExecutorTypes({ config: {}, source: 'cfg', env: ENV })
    ).toEqual([]);
  });

  test.each([
    ['not an array', { name: 'expert' }, 'must be an array'],
    ['an entry not an object', ['expert'], 'must be an object'],
    ['a name off the pattern', [{ name: 'Expert', handler: HANDLER }], 'name'],
    [
      'a built-in type',
      [{ name: 'agent', handler: HANDLER }],
      'is a built-in executor type',
    ],
    [
      'a type listed twice',
      [
        { name: 'expert', handler: HANDLER },
        { name: 'expert', handler: HANDLER },
      ],
      'is listed twice',
    ],
    ['no handler', [{ name: 'expert' }], '`handler` must be an object'],
    [
      'a handler secret the environment lacks',
      [{ name: 'expert', handler: { ...HANDLER, secret_env: 'MISSING' } }],
      'MISSING',
    ],
  ])('refuses %s', (_label, types, message) => {
    expect(() => {
      return parse(types);
    }).toThrow(message);
  });
});

describe('initPlaybookExecutorTypes', () => {
  afterEach(() => {
    delete process.env[IAM_REGISTRATIONS_CONFIG_ENV];
    delete process.env.EXECUTOR_SECRET;
    registerPlaybookExecutorTypes({ registrations: [] });
  });

  test('registers the types the configured file declares', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'executor-types-'));
    const file = path.join(dir, 'iam.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        playbook_executor_types: [{ name: 'expert', handler: HANDLER }],
      })
    );
    process.env[IAM_REGISTRATIONS_CONFIG_ENV] = file;
    process.env.EXECUTOR_SECRET = ENV.EXECUTOR_SECRET;

    initPlaybookExecutorTypes();

    expect(findPlaybookExecutorType('expert')?.handler.url).toBe(HANDLER.url);
    expect(isPlaybookExecutorType('expert')).toBe(true);
  });

  test('registers none when no file is configured', () => {
    initPlaybookExecutorTypes();

    expect(isPlaybookExecutorType('expert')).toBe(false);
    expect(isPlaybookExecutorType('agent')).toBe(true);
  });
});
