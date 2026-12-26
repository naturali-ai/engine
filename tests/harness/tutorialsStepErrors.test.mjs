// A tutorial step that answers an error fails the tutorial unless the page
// annotates it, whatever hides the error from the shell's exit code.
// Run: pnpm run test:harness
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const RUNNER = fileURLToPath(new URL('../tutorials-tests.sh', import.meta.url));

const FORBIDDEN = {
  status: 403,
  error: { code: 'FORBIDDEN', message: 'Forbidden: denied "tools:CallTool"' },
};

let workDir;

before(() => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tutorials-errors-'));
  // Stands in for the CLI: prints $STDOUT and $STDERR, exits $CODE.
  fs.writeFileSync(
    path.join(workDir, 'naturali-engine'),
    `#!/bin/bash\nprintf '%s' "$STDOUT"\nprintf '%s' "$STDERR" >&2\nexit "\${CODE:-0}"\n`,
    { mode: 0o755 }
  );
});

after(() => {
  fs.rmSync(workDir, { recursive: true, force: true });
});

const run = (args) => {
  const file = path.join(workDir, 'tutorial.md');
  fs.writeFileSync(
    file,
    `<TabItem value="cli">\n\n\`\`\`bash\n${args.commands}\n\`\`\`\n\n</TabItem>\n`
  );
  const result = spawnSync('bash', [RUNNER, file], {
    encoding: 'utf-8',
    env: {
      ...process.env,
      PATH: `${workDir}:${process.env.PATH}`,
      NATURALI_ENGINE_BASE_URL: 'http://127.0.0.1:1',
      HOME: workDir,
      STDOUT: args.body === undefined ? '' : JSON.stringify(args.body),
      STDERR: args.refusal === undefined ? '' : JSON.stringify(args.refusal),
      CODE: args.refusal === undefined ? '0' : '1',
    },
  });
  return { code: result.status, output: result.stdout + result.stderr };
};

const generationWith = (output) => {
  return {
    id: 'gen_1',
    status: 'completed',
    output: {
      response_messages: [
        { role: 'tool', content: [{ type: 'tool-result', output }] },
      ],
    },
  };
};

describe('a refused call fails the step', () => {
  for (const [name, commands] of [
    ['piped into jq', `naturali-engine get-document | jq '.'`],
    ['captured through jq', `ID=$(naturali-engine create-tool | jq -r '.id')`],
    ['exported', `export ID=$(naturali-engine create-tool)`],
    ['followed by a command that passes', 'naturali-engine get-document; true'],
    ['in a loop', 'for i in 1 2; do naturali-engine get-document; true; done'],
  ]) {
    test(name, () => {
      const { code, output } = run({ commands, refusal: FORBIDDEN });
      assert.equal(code, 1, output);
      assert.match(output, /Command failed .*\n403\t.*FORBIDDEN/);
    });
  }

  test('a failure upstream of a pipe that is not a call', () => {
    const { code, output } = run({ commands: 'false | cat' });
    assert.equal(code, 1, output);
  });
});

describe('an error a 2xx body carries fails the step', () => {
  for (const [name, body] of [
    ['a refused tool call', generationWith({ type: 'json', value: FORBIDDEN })],
    [
      'a tool result marked as an error',
      generationWith({ type: 'error-text', value: 'fetch failed' }),
    ],
    [
      'an error quoted in a text',
      { content: `The tool returned: ${JSON.stringify(FORBIDDEN)}` },
    ],
    ['errored eval items', { id: 'evrun_1', errored_count: 4 }],
    ['a failed resource in a list', { data: [{ id: 'x', status: 'failed' }] }],
  ]) {
    test(name, () => {
      const { code, output } = run({
        commands: `R=$(naturali-engine start | jq '.')`,
        body,
      });
      assert.equal(code, 1, output);
    });
  }

  test('a clean body passes and reaches the pipe unchanged', () => {
    const { code, output } = run({
      commands: `naturali-engine start | jq -e '.errored_count == 0 and .error == null'`,
      body: { status: 'completed', error: null, errored_count: 0 },
    });
    assert.equal(code, 0, output);
  });
});

test('curl fails the step on an HTTP error', () => {
  const port = 18_000 + (process.pid % 10_000);
  const { code, output } = run({
    commands: [
      `node -e 'require("http").createServer((q, r) => { r.statusCode = 404; r.end("{}"); }).listen(${port})' &`,
      '# → retry 20',
      `node -e 'require("net").connect(${port}, "127.0.0.1").on("connect", () => process.exit(0)).on("error", () => process.exit(1))'`,
      `curl -s http://127.0.0.1:${port}/ | jq '.'`,
    ].join('\n'),
  });
  assert.equal(code, 1, output);
  assert.match(output, /Command failed .*\n404\t/);
});

describe('annotations', () => {
  const call = `naturali-engine get-document | jq '.'`;

  for (const [annotation, args] of [
    ['403', { refusal: FORBIDDEN }],
    ['expect-fail', { refusal: FORBIDDEN }],
    ['403', { body: generationWith({ type: 'json', value: FORBIDDEN }) }],
    ['ignore', { refusal: FORBIDDEN }],
  ]) {
    test(`# → ${annotation} accepts ${Object.keys(args)[0]}`, () => {
      const { code, output } = run({
        commands: `# → ${annotation}\n${call}`,
        ...args,
      });
      assert.equal(code, 0, output);
    });
  }

  test('a status refuses another status', () => {
    const { code, output } = run({
      commands: `# → 409\n${call}`,
      refusal: FORBIDDEN,
    });
    assert.equal(code, 1, output);
    assert.match(output, /Expected 409 .*\n403\t/);
  });

  test('a status refuses a failure that is no HTTP error', () => {
    const { code, output } = run({ commands: '# → 403\nfalse' });
    assert.equal(code, 1, output);
  });

  test('an expected error that does not happen fails', () => {
    const { code, output } = run({
      commands: `# → expect-fail\n${call}`,
      body: { id: 'doc_1' },
    });
    assert.equal(code, 1, output);
  });

  test('an unknown annotation, or one with no command, is refused', () => {
    for (const commands of ['# → 403 Forbidden\ntrue', 'true\n# → 403']) {
      const { code, output } = run({ commands });
      assert.equal(code, 1, output);
      assert.match(output, /annotation/i);
    }
  });
});
