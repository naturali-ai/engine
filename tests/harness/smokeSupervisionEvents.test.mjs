import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fs.readFileSync(
  fileURLToPath(new URL('../smoke-tests.sh', import.meta.url)),
  'utf-8'
);
const [helper] = SCRIPT.match(
  /^submit_supervision_event\(\) \{$[\s\S]*?^\}$/m
) ?? [''];

/**
 * An event sent while the clock decides the same supervision is refused as
 * busy, and its sender sends it again. The helper of the smoke script does.
 */
describe('an event the smoke script sends to a supervision', () => {
  let dir;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-events-'));
    // Answers with each code in turn, the last one for good; `ok` succeeds.
    fs.writeFileSync(
      path.join(dir, 'cli.sh'),
      `echo "$*" >> "$DIR/calls"
N=$(wc -l < "$DIR/calls")
CODE=$(echo "$CODES" | cut -d, -f"$N")
[ -n "$CODE" ] || CODE=\${CODES##*,}
if [ "$CODE" = ok ]; then echo '{"replayed":false}'; exit 0; fi
echo "{\\"status\\":409,\\"error\\":{\\"code\\":\\"$CODE\\"}}" >&2
exit 1
`
    );
  });
  after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const submit = (codes) => {
    const calls = path.join(dir, 'calls');
    fs.rmSync(calls, { force: true });
    const { status, stderr, stdout } = spawnSync(
      'sh',
      [
        '-c',
        `set -e
NATURALI_ENGINE_CLI="sh $DIR/cli.sh"
sleep() { :; }
${helper}
submit_supervision_event --supervision_id sup_1 --event '{"id":"one"}'`,
      ],
      {
        encoding: 'utf-8',
        env: { ...process.env, DIR: dir, CODES: codes },
      }
    );
    const sent = fs.readFileSync(calls, 'utf-8').trim().split('\n');
    return { status, stderr, stdout, sent };
  };

  test('is sent again, the same, while the supervision is busy', () => {
    const { sent, status, stderr, stdout } = submit(
      'SUPERVISION_BUSY,SUPERVISION_BUSY,ok'
    );
    assert.equal(status, 0);
    assert.deepEqual(JSON.parse(stdout), { replayed: false });
    assert.equal(stderr, '');
    assert.equal(sent.length, 3);
    assert.equal(new Set(sent).size, 1);
    assert.match(sent[0], /^submit-supervision-event .*"id":"one"/);
  });

  test('fails at once on any other error, and shows it', () => {
    const { sent, status, stderr } = submit('SUPERVISION_STALE,ok');
    assert.notEqual(status, 0);
    assert.match(stderr, /SUPERVISION_STALE/);
    assert.equal(sent.length, 1);
  });

  test('fails on a supervision that stays busy, and says so', () => {
    const { sent, status, stderr } = submit('SUPERVISION_BUSY');
    assert.notEqual(status, 0);
    assert.match(stderr, /SUPERVISION_BUSY/);
    assert.ok(sent.length > 1);
  });

  test('is sent through the helper alone', () => {
    assert.equal(SCRIPT.match(/submit-supervision-event/g)?.length, 1);
    assert.match(helper, /submit-supervision-event/);
  });
});
