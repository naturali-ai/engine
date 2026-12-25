import createDebug from 'debug';
import { db } from 'src/db';

import type { ActorDecisionsWhere } from './decisionActors';
import {
  type DecisionStatus,
  findDecisionRows,
  mapDecision,
  type MappedDecision,
} from './decisionRecord';
import { type Page, paginatedList } from './pagination';
import { projectScopeWhere } from './projectScope';
import {
  applyFilterWhere,
  compileStructuredWhere,
  type StructuredFilter,
} from './structuredFilter';
import { timeRangeWhere } from './timeRange';

const log = createDebug('naturali-engine:decisions');

/** The list roots its query at the `Decision` alias. */
const DECISION_METADATA_COLUMN = 'Decision.metadata_jsonb';

export const listDecisions = async (args: {
  projectIds?: number[];
  deciderId?: string;
  statuses?: readonly DecisionStatus[];
  answererTypes?: readonly string[];
  sourceTypes?: readonly string[];
  /** The served actor's decisions only (`rest/v1/decisionServedActor.ts`). */
  actorWhere?: ActorDecisionsWhere;
  expiresFrom?: Date;
  expiresTo?: Date;
  /** Structured question about the `metadata` bag. */
  metadata?: StructuredFilter;
  limit?: number;
  cursor?: string;
}): Promise<Page<MappedDecision>> => {
  log('listDecisions: projectIds=%o', args.projectIds);
  const where: Record<string | symbol, unknown> = {
    ...args.actorWhere,
    ...projectScopeWhere({ projectIds: args.projectIds }),
  };
  if (args.deciderId !== undefined) where.deciderId = args.deciderId;
  if (args.statuses?.length) where.status = args.statuses;
  if (args.answererTypes?.length) where.answererType = args.answererTypes;
  if (args.sourceTypes?.length) where.sourceType = args.sourceTypes;
  const expiresAt = timeRangeWhere({
    from: args.expiresFrom,
    to: args.expiresTo,
  });
  if (expiresAt) where.expiresAt = expiresAt;
  applyFilterWhere({
    where,
    fragments: compileStructuredWhere({
      filter: args.metadata,
      column: DECISION_METADATA_COLUMN,
    }),
  });

  return paginatedList({
    limit: args.limit,
    cursor: args.cursor,
    filters: {
      projectIds: args.projectIds,
      deciderId: args.deciderId,
      statuses: args.statuses,
      answererTypes: args.answererTypes,
      sourceTypes: args.sourceTypes,
      expiresFrom: args.expiresFrom,
      expiresTo: args.expiresTo,
      metadata: args.metadata,
    },
    where,
    order: [['createdAt', 'DESC']],
    model: db.Decision,
    query: ({ where: pageWhere, limit, order }) => {
      return findDecisionRows({ where: pageWhere, limit, order });
    },
    map: mapDecision,
  });
};
