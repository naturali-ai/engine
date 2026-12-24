import type { JsonObject, Memory } from '@naturali/control';
import createDebug from 'debug';

import { db } from '../db';
import { activeStop } from './actionStops';
import { databaseNow } from './databaseTime';
import {
  assertAccepted,
  assertEvent,
  decide,
  type Submission,
} from './supervisionDecision';
import { supervisionNotFound } from './supervisions';

const log = createDebug('naturali-engine:supervisions');

type Preview = {
  decision: {
    status: string;
    reason: string;
    state_from: string;
    state_to: string;
    rule_id: string | null;
    wake_at: string | null;
  };
  action: JsonObject | null;
  memory: Memory;
  inputs: {
    name: string;
    status: string;
    chosen: string[];
    deadline: string | null;
    candidates: { observation_id: string; withdrawn_by: string | null }[];
  }[];
};

/**
 * What the event would decide now, read in one snapshot. It takes no lock, so
 * nobody waits for it and it waits for nobody.
 */
export const previewEvent = async (
  args: Pick<Submission, 'event' | 'supervision'>
): Promise<Preview> => {
  const { supervision, event } = args;
  const { id, projectId, publicId } = supervision;
  log('previewEvent: id=%s type=%s', publicId, event.type);
  return db.sequelize.transaction(async (transaction) => {
    await db.sequelize.query(
      'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY',
      { transaction }
    );
    const current = await db.Supervision.findByPk(id, { transaction });
    if (!current) throw supervisionNotFound(publicId);
    const { generation: expectedGeneration } = current;
    const sent = { ...args, expectedGeneration };
    assertEvent(sent);
    assertAccepted({ ...sent, current });
    const { result } = await decide({
      ...args,
      current,
      stop: await activeStop({ projectId, transaction }),
      now: (await databaseNow(transaction)).toISOString(),
      transaction,
    });
    const { decision, inputs } = result.record;
    const { action_commitment: _none, ...decided } = decision;
    return {
      decision: decided,
      action: result.action,
      memory: result.supervision.memory,
      inputs: inputs.map(({ candidates, ...input }) => {
        return {
          ...input,
          candidates: candidates.map(({ observation_id, withdrawn_by }) => {
            return { observation_id, withdrawn_by };
          }),
        };
      }),
    };
  });
};
