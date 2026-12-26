import fs from 'node:fs';
import path from 'node:path';

import type { Exploring, Step, Verdict } from './model';

const PATHS = path.join(__dirname, '../../../conformance/paths');

/**
 * Holds the published paths of the kind to the ones that lead to each decision
 * in these worlds, but to `stopped`: a stop is of the whole project.
 * `UPDATE_PATHS=1` writes them.
 */
export const expectPublished = (
  explored: {
    exploring: Pick<Exploring<unknown>, 'kind' | 'config'>;
    paths: Verdict['paths'];
  }[]
): void => {
  const [{ kind, config }] = explored.map(({ exploring }) => {
    return exploring;
  });
  const paths: Record<string, Step[]> = {};
  for (const { exploring, paths: found } of explored) {
    for (const [decision, steps] of Object.entries(found)) {
      const isStopped = steps.some(({ stops }) => {
        return stops !== undefined;
      });
      if (isStopped) expect(decision).toContain('> stopped >');
      if (paths[decision] || isStopped) continue;
      expect(exploring.config).toEqual(config);
      paths[decision] = steps;
    }
  }
  const content = `${JSON.stringify({ kind, config, paths }, null, 2)}\n`;
  const file = path.join(PATHS, `${kind.key}.json`);
  if (process.env.UPDATE_PATHS) fs.writeFileSync(file, content);
  expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual(
    JSON.parse(content)
  );
};
