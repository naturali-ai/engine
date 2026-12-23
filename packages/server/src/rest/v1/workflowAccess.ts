import type { Context } from 'src/Context';
import { notFound } from 'src/errors';
import { projectSrn } from 'src/lib/srnNames';
import { resourceTagCheck } from 'src/lib/tags';
import { getWorkflow } from 'src/lib/workflows';

import { requireAuth } from './helpers';
import { requireAllowed } from './resourceAccess';

/**
 * The workflow `workflow_id` names, once the caller may take `action` on it:
 * a missing one is a 404 before any permission is consulted, and its bags
 * are the check's.
 */
export const authorizeWorkflow = async (args: {
  ctx: Context;
  action: string;
}) => {
  const { ctx } = args;
  requireAuth(ctx);
  const id = ctx.params['workflow_id'] as string;
  const workflow = await getWorkflow({ id });
  await requireAllowed({
    ctx,
    check: {
      projectPublicId: workflow.project_id!,
      action: args.action,
      resource: projectSrn({
        projectId: workflow.project_id!,
        type: 'workflow',
        id: workflow.id,
      }),
      ...resourceTagCheck({
        resourceType: 'workflow',
        tags: workflow.tags,
        systemTags: workflow.system_tags,
      }),
    },
    notFound: notFound({ noun: 'Workflow', id, code: 'WORKFLOW_NOT_FOUND' }),
  });
  return workflow;
};
