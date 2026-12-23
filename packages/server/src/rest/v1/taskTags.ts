import { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import { mergeTags } from 'src/lib/tags';
import { updateTask } from 'src/lib/tasksUpdate';

import { registerTagRoutes } from './tagRoutes';
import { authorizeTask } from './taskAccess';

const taskTagsRouter = new Router<Context>();

registerTagRoutes({
  router: taskTagsRouter,
  path: '/tasks/:task_id/tags',
  resolve: ({ ctx, access }) => {
    return authorizeTask({
      ctx,
      action: access === 'read' ? 'tasks:GetTask' : 'tasks:UpdateTask',
      id: ctx.params.task_id,
    });
  },
  readTags: async ({ resource }) => {
    return resource.tags;
  },
  writeTags: async ({ resource, tags, merge }) => {
    const updated = await updateTask({
      id: resource.id,
      tags: mergeTags({ current: resource.tags, incoming: tags, merge }),
    });
    return updated.tags;
  },
  systemTags: {
    action: 'tasks:UpdateTaskSystemTags',
    target: ({ resource }) => {
      return { type: 'task', publicId: resource.id };
    },
  },
});

export { taskTagsRouter };
