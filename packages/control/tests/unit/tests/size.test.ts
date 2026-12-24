import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const SOURCE = join(__dirname, '../../../src');

/** Lines that hold code: neither blank nor a comment. */
const linesOf = (folder: string): number => {
  let lines = 0;
  for (const path of readdirSync(folder, {
    recursive: true,
    encoding: 'utf8',
  })) {
    if (!path.endsWith('.ts')) continue;
    const code = readFileSync(join(folder, path), 'utf8')
      .replaceAll(/^\s*\/\*[\s\S]*?\*\//gm, '')
      .split('\n');
    lines += code.filter((line) => {
      return line.trim() !== '' && !line.trim().startsWith('//');
    }).length;
  }
  return lines;
};

describe('size', () => {
  // To pass a limit is the owner's decision, never a side effect of a change.
  test('decides in at most 2,000 lines, and holds at most 4,500', () => {
    const deciding =
      linesOf(join(SOURCE, 'expr')) + linesOf(join(SOURCE, 'supervision'));
    expect(deciding).toBeGreaterThan(1000);
    expect(deciding).toBeLessThanOrEqual(2000);
    expect(linesOf(SOURCE)).toBeLessThanOrEqual(4500);
  });
});
