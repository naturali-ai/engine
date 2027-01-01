import { randomUUID } from 'node:crypto';

import createDebug from 'debug';

import { db } from '../db';
import type { CallSubject } from './callSubject';
import { PLATFORM_PROVIDER } from './platformProvider';
import { assertSearchWithinQuota } from './quotaRuns';
import { insertUsageEvent, reportLostUsageEvent } from './usageEventWrite';

const log = createDebug('naturali-engine:usage');

const SEARCH_MODEL = 'knowledge-search';

export const KNOWLEDGE_SEARCH_METER_TYPE = 'knowledge_search';

const recordKnowledgeSearch = async (args: {
  subject: CallSubject;
}): Promise<void> => {
  await db.sequelize.transaction(async (transaction) => {
    await insertUsageEvent({
      subject: args.subject,
      defaults: {
        meterType: KNOWLEDGE_SEARCH_METER_TYPE,
        provider: PLATFORM_PROVIDER,
        model: SEARCH_MODEL,
        costUsd: null,
        // A repeated search is a second search, so the key is unique per call.
        idempotencyKey: `search:${randomUUID()}`,
      },
      transaction,
    });
  });
};

/**
 * Runs one direct knowledge search and writes its `knowledge_search` event,
 * unpriced, whatever the outcome; one a `runs` quota refuses never starts and
 * writes nothing. A search work makes is metered by the tool call or the
 * generation it runs in, never here. The write never fails the search.
 */
export const meterKnowledgeSearch = async <T>(args: {
  subject: CallSubject;
  search: () => Promise<T>;
}): Promise<T> => {
  const { subject } = args;
  log('meterKnowledgeSearch: project=%d', subject.projectId);
  await assertSearchWithinQuota({ subject });
  try {
    return await args.search();
  } finally {
    try {
      await recordKnowledgeSearch({ subject });
    } catch (error) {
      reportLostUsageEvent({
        recorder: 'meterKnowledgeSearch',
        detail: `project=${subject.projectId}`,
        error,
      });
    }
  }
};
