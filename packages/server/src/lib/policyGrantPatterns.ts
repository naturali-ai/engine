import { matchGlob } from '@ttoss/iam';

import type { Condition, PolicyOwner } from './iam';
import { EVERY_PROJECT } from './policyCarriers';
import { srnPatternCovers, srnPatternError, srnPatternsOverlap } from './srn';
import { policyOwnerRoot } from './srnEvaluation';
import { projectSrn } from './srnNames';

/** Each organization's member projects, read when the policy is written. */
export type GroupMembers = ReadonlyMap<string, readonly string[]>;

const PROJECT_PREFIX = 'srn:project/';

/**
 * A pattern rooted at a project glob, re-rooted at each of `projects` it
 * matches; `null` when it is not rooted at a project.
 */
export const rerootAtProjects = (args: {
  pattern: string;
  projects: readonly string[];
}): string[] | null => {
  if (!args.pattern.startsWith(PROJECT_PREFIX)) return null;
  const [segment, ...rest] = args.pattern
    .slice(PROJECT_PREFIX.length)
    .split('/');
  if (segment === '**') return null;
  return args.projects
    .filter((project) => {
      return matchGlob({ pattern: segment, value: project });
    })
    .map((project) => {
      return [projectSrn({ projectId: project }), ...rest].join('/');
    });
};

/**
 * The patterns an `Allow` resource reaches within its owner's reach, with
 * membership read at write time; `*` reads as the reach itself. A pattern
 * beyond the reach stays as written, so covering it asks the most.
 */
export const reachPatterns = (args: {
  pattern: string;
  owner: PolicyOwner;
  members: GroupMembers;
}): string[] => {
  const { pattern, owner } = args;
  if (owner === 'top') return [pattern];
  const root = policyOwnerRoot(owner) ?? pattern;
  if (owner.type === 'project') return pattern === '*' ? [root] : [pattern];
  const projects = args.members.get(owner.id) ?? [];
  if (pattern === '*') {
    return [
      root,
      ...projects.map((projectId) => {
        return projectSrn({ projectId });
      }),
    ];
  }
  return rerootAtProjects({ pattern, projects }) ?? [pattern];
};

/**
 * A granted pattern as it reaches inside the project its carrier acts in: a
 * pattern naming another project reaches nothing there. In `EVERY_PROJECT` it
 * reaches as its owner allows.
 */
export const withinCarrierProject = (args: {
  pattern: string;
  projectPublicId: string;
}): string[] => {
  const { pattern, projectPublicId } = args;
  if (projectPublicId === EVERY_PROJECT) return [pattern];
  if (pattern === '*') return [projectSrn({ projectId: projectPublicId })];
  return (
    rerootAtProjects({ pattern, projects: [projectPublicId] }) ?? [pattern]
  );
};

export const canonicalCondition = (
  condition: Condition | undefined
): string => {
  if (!condition) return '';
  const operators = Object.keys(condition).sort() as (keyof Condition)[];
  return JSON.stringify(
    operators.map((operator) => {
      const block = condition[operator] ?? {};
      return [
        operator,
        Object.keys(block)
          .sort()
          .map((key) => {
            return [key, block[key]];
          }),
      ];
    })
  );
};

export const patternsOverlap = (a: string, b: string): boolean => {
  if (a === '*' || b === '*') return true;
  if (srnPatternError(a) || srnPatternError(b)) return false;
  return srnPatternsOverlap({ a, b });
};

export const patternCovers = (outer: string, inner: string): boolean => {
  if (outer !== '*' && srnPatternError(outer)) return false;
  if (inner !== '*' && srnPatternError(inner)) return false;
  return srnPatternCovers({ outer, inner });
};
