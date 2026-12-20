import type { AuthUser } from '../Context';
import { db } from '../db';
import { type StartableType, startCheck, startTarget } from './startActions';
import { resourceTagCheck } from './tags';
import { assertAllowedUnder } from './turnAuthority';
import { requireWorkAuthority, type WorkAuthority } from './workAuthority';

/** Starts whose entry point is not `gateToolCall` or `gateGenerationStart`. */
export type GatedStartType = Exclude<StartableType, 'agent' | 'tool'>;

/**
 * The start check a decider, workflow, orchestration or eval crosses at its
 * entry point, under the authority the work runs under, before anything is
 * recorded. No caller starting one for someone else checks it again.
 */
export const gateStart = async (args: {
  type: GatedStartType;
  id: string;
  projectId: number;
  authority: WorkAuthority | null;
  /** The action keys the start supplies (`taskChecks.ts`). */
  context?: Record<string, string>;
  /** The request making the start, checked with its caller context; absent for work. */
  caller: AuthUser | undefined;
}): Promise<void> => {
  const authority = requireWorkAuthority({
    authority: args.authority,
    work: `The start of ${args.type} '${args.id}'`,
  });
  const project = await db.Project.findByPk(args.projectId, {
    attributes: ['publicId'],
    rejectOnEmpty: true,
  });
  const projectPublicId = project.publicId as string;
  await assertAllowedUnder({
    authority,
    caller: args.caller,
    checks: [
      {
        projectPublicId,
        ...(await startCheck({
          projectPublicId,
          type: args.type,
          id: args.id,
        })),
        context: {
          ...args.context,
          ...resourceTagCheck({
            resourceType: startTarget(args).type,
            tags: null,
            systemTags: null,
          }).context,
        },
      },
    ],
  });
};
