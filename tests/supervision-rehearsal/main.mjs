/**
 * The loop of `evolution-line` over a real Git repository, and of `restock`
 * over a shop, with who proposes, measures, executes and settles outside the
 * server. Each export is then audited by `naturali-control-audit`, alone.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { done, enter } from './engine.mjs';
import { finds, scenarios, stopped } from './scenarios.mjs';

const CONTROL = path.join(import.meta.dirname, '../../packages/control');

const kindOf = (name) => {
  const file = path.join(CONTROL, 'conformance/kinds', `${name}.json`);
  return JSON.parse(fs.readFileSync(file, 'utf-8'));
};

const auditOutside = async (supervision) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rehearsal-export-'));
  const file = path.join(directory, 'supervision.jsonl');
  fs.writeFileSync(file, await supervision.exported());
  // It exits otherwise than with 0 for what it cannot verify.
  const audit = path.join(CONTROL, 'dist/audit.mjs');
  execFileSync('node', [audit, file], { encoding: 'utf-8' });
  fs.rmSync(directory, { recursive: true });
};

const cast = await enter();
const { project_id, owner } = cast;
for (const name of ['evolution-line', 'restock']) {
  const body = { project_id, content: kindOf(name) };
  await done(owner.client.supervisions.publishSupervisionKind({ body }));
}

const run = async ([name, play]) => {
  const startedAt = Date.now();
  try {
    await play({ cast });
    console.log(`ok: ${name} (${Date.now() - startedAt} ms)`);
    return true;
  } catch (error) {
    console.error(`FAILED: ${name}\n`, error);
    return false;
  }
};

const audited = ([name, play]) => {
  const end = async (args) => {
    await auditOutside(await play(args));
  };
  return [name, end];
};

const together = [...Object.entries(scenarios).map(audited), ...finds];
const ends = await Promise.all(together.map(run));
ends.push(await run(audited(['a stop takes the action back', stopped])));
if (ends.includes(false)) process.exit(1);
