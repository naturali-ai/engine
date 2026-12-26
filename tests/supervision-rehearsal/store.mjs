import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const env = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Lab',
  GIT_AUTHOR_EMAIL: 'lab@example.org',
  GIT_COMMITTER_NAME: 'Lab',
  GIT_COMMITTER_EMAIL: 'lab@example.org',
};

/**
 * A store, one commit after another. `sales` may take only what `prices/index`
 * gives; the base already breaks that twice, and the proposal once more.
 */
const HISTORY = [
  {
    'prices/internal.mjs': 'export const priceOf = (n) => n * 100;\n',
    'prices/index.mjs': "export { priceOf } from './internal.mjs';\n",
    'sales/total.mjs':
      "import { priceOf } from '../prices/internal.mjs';\nexport const total = (n) => priceOf(n);\n",
    'sales/discount.mjs':
      "import { priceOf } from '../prices/internal.mjs';\nexport const discount = (n) => priceOf(n) / 10;\n",
  },
  {
    'sales/loyalty.mjs':
      "import { priceOf } from '../prices/internal.mjs';\nexport const charge = (n, past) => (past >= 10 ? 0.9 : 1) * priceOf(n);\n",
  },
  {
    'sales/loyalty.mjs':
      "import { priceOf } from '../prices/index.mjs';\nexport const charge = (n, past) => (past >= 10 ? 0.9 : 1) * priceOf(n);\n",
  },
];

const CHECKS = {
  total:
    "import { total } from './sales/total.mjs'; if (total(4) !== 400) throw 1;",
  discount:
    "import { discount } from './sales/discount.mjs'; if (discount(2) !== 20) throw 1;",
};

const MAIN = 'refs/heads/main';

export const openStore = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rehearsal-store-'));
  const git = (...args) => {
    const options = { env, encoding: 'utf-8', stdio: 'pipe' };
    return execFileSync('git', ['-C', root, ...args], options).trim();
  };
  git('init', '-q', '-b', 'work');
  const [base, proposal, repaired] = HISTORY.map((files, index) => {
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(root, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
    git('add', '.');
    git('commit', '-q', '-m', `change ${index}`);
    return git('rev-parse', 'HEAD');
  });
  git('update-ref', MAIN, base);
  return {
    name: path.basename(root),
    base,
    proposal,
    repaired,
    main: () => {
      return git('rev-parse', MAIN);
    },
    /** Moves `main`, and only from `expected` where it is given. */
    move: ({ revision, expected }) => {
      git('update-ref', MAIN, revision, ...(expected ? [expected] : []));
    },
    /** Runs the checks of the store on the files of a revision. */
    check: (revision) => {
      git('checkout', '-q', '--detach', revision);
      const run = { passed: [], failed: [], promote: [] };
      for (const [name, code] of Object.entries(CHECKS)) {
        const args = ['--input-type=module', '-e', code];
        try {
          execFileSync('node', args, { cwd: root, stdio: 'pipe' });
          run.passed.push(name);
        } catch {
          run.failed.push(name);
        }
      }
      return run;
    },
    /** The files of `sales` that reach inside `prices`. */
    imports: (revision) => {
      const found = git(
        'grep',
        '-l',
        'prices/internal',
        revision,
        '--',
        'sales'
      );
      return found.split('\n').map((line) => {
        return line.split(':')[1];
      });
    },
  };
};
