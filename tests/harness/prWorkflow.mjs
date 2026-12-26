import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { compileFunction } from 'node:vm';

import { touchesSchema } from '../../.github/scripts/schemaChanges.mjs';

export const ROOT = new URL('../..', import.meta.url).pathname;

const { load } = createRequire(join(ROOT, 'packages/server/package.json'))(
  'js-yaml'
);

export const readYaml = (args) => {
  return load(readFileSync(join(ROOT, args.file), 'utf-8'));
};

export const PR = readYaml({ file: '.github/workflows/pr.yml' });

/** A `dorny/paths-filter` pattern on one file; a negated one matches the rest. */
export const patternMatches = (args) => {
  const { pattern, file } = args;
  if (pattern.startsWith('!')) {
    return !patternMatches({ pattern: pattern.slice(1), file });
  }
  if (/[?[\]{}()!+@\\]/.test(pattern)) {
    throw new Error(`unsupported glob syntax: ${pattern}`);
  }
  const source = pattern
    .split(/(\*\*\/|\*\*|\*)/)
    .map((part) => {
      if (part === '**/') return '(?:.*/)?';
      if (part === '**') return '.*';
      if (part === '*') return '[^/]*';
      return part.replace(/[.^$|]/g, '\\$&');
    })
    .join('');
  return new RegExp(`^${source}$`).test(file);
};

const pathsFilters = () => {
  const step = PR.jobs.changes.steps.find(({ id }) => {
    return id === 'filter';
  });
  const { filters, ...others } = step.with;
  if (Object.keys(others).length > 0) {
    throw new Error(`unread paths-filter inputs: ${Object.keys(others)}`);
  }
  return Object.entries(load(filters));
};

const FILTERS = pathsFilters();

/** What the `filter` step answers: a filter is on when any pattern matches any file. */
const filterOutputs = (args) => {
  return Object.fromEntries(
    FILTERS.map(([name, patterns]) => {
      const on = args.files.some((file) => {
        return patterns.some((pattern) => {
          return patternMatches({ pattern, file });
        });
      });
      return [name, String(on)];
    })
  );
};

const EXPRESSION_FUNCTIONS = {
  always: () => {
    return true;
  },
  contains: (list, item) => {
    return list.includes(item);
  },
  fromJSON: JSON.parse,
};

/** A workflow expression's value; a name `context` does not hold throws. */
const evaluate = (args) => {
  const scope = { ...EXPRESSION_FUNCTIONS, ...args.context };
  return compileFunction(
    `return (${args.expression});`,
    Object.keys(scope)
  )(...Object.values(scope));
};

/** The `github` context of a first run on a pull request whose merge is requested. */
export const MERGE_REQUESTED = {
  event_name: 'pull_request',
  event: { pull_request: { auto_merge: { merge_method: 'squash' } } },
  run_attempt: 1,
};

/** The ids of the jobs a run starts when the diff is `files`. */
export const startedJobs = (args) => {
  const { files, github = MERGE_REQUESTED } = args;
  const steps = {
    filter: { outputs: filterOutputs({ files }) },
    gate: { outputs: {} },
    schema: { outputs: { schema: String(touchesSchema({ files })) } },
    tree: { outputs: {} },
  };
  const outputs = Object.fromEntries(
    Object.entries(PR.jobs.changes.outputs).map(([name, value]) => {
      const expression = value.replace(/^\$\{\{(.*)\}\}$/, '$1');
      return [
        name,
        String(evaluate({ expression, context: { steps, github } })),
      ];
    })
  );
  const starts = (id) => {
    const { if: expression = 'true', needs = [] } = PR.jobs[id];
    const context = { github, needs: { changes: { outputs } } };
    return (
      evaluate({ expression: String(expression), context }) &&
      (expression === 'always()' || [needs].flat().every(starts))
    );
  };
  return Object.keys(PR.jobs).filter(starts);
};

/** The name the last job reports when `changes` ended with `result`. */
export const finalCheckName = (args) => {
  const name = PR.jobs['all-checks'].name;
  const expression = name.match(/^\$\{\{(.*)\}\}$/)?.[1];
  if (!expression) return name;
  const context = { needs: { changes: { result: args.result } } };
  return evaluate({ expression, context });
};
