import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';
import { db } from 'src/db';

import { emitEvents } from './eventBus';
import {
  dependencyMomentsEvents,
  fireDependencyMoments,
} from './taskDependencyMoments';
import { freedAmong, unheldAmong } from './taskReadiness';
import { discardTaskDeadlines } from './tasksDeadlines';
import { discardTaskDispatch } from './tasksQueue';

const log = createDebug('naturali-engine:tasks');

/**
 * Deletes the task and, by cascade, its edges; a dependent it was the last
 * open blocker of is freed, and a dependency it was the last open dependent of
 * is released.
 */
export const deleteTask = async (args: { id: string }) => {
  log('deleteTask: id=%s', args.id);
  const task = await db.Task.findOne({
    where: { publicId: args.id },
    rejectOnEmpty: true,
  });
  const moments = await db.sequelize.transaction(async (t) => {
    const dependents = await db.TaskDependency.findAll({
      where: { dependsOnTaskId: task.id as number },
      attributes: ['taskId'],
      transaction: t,
    });
    const dependencies = await db.TaskDependency.findAll({
      where: { taskId: task.id as number, dependsOnTaskId: { [Op.ne]: null } },
      attributes: ['dependsOnTaskId'],
      transaction: t,
    });
    const taskIds = [task.id as number];
    await discardTaskDispatch({ taskIds, transaction: t });
    await discardTaskDeadlines({ taskIds, transaction: t });
    await task.destroy({ transaction: t });
    if (task.status !== 'open') return null;
    const freed = await freedAmong({
      candidateIds: dependents.map((edge) => {
        return edge.taskId;
      }),
      transaction: t,
    });
    const unheld = await unheldAmong({
      candidateIds: dependencies.flatMap((edge) => {
        return edge.dependsOnTaskId === null ? [] : [edge.dependsOnTaskId];
      }),
      transaction: t,
    });
    const left = {
      freed,
      unheld,
      projectId: task.projectId as number,
      cause: { task_id: task.publicId, state: task.state },
    };
    await emitEvents({
      events: await dependencyMomentsEvents({ ...left, transaction: t }),
      transaction: t,
    });
    return left;
  });
  if (moments) await fireDependencyMoments({ ...moments, chainDepth: 0 });
};
