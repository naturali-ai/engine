import { db } from 'src/db';
import {
  type HeldApproval,
  type OpenApprovalArgs,
  openApprovalDecision,
} from 'src/lib/decisionApprovals';
import { decisionExpiries } from 'src/lib/decisionExpiryQueue';
import { drainQueue } from 'src/lib/queue';

import { authenticatedTestClient } from '../testClient';

/**
 * Approval decisions are opened by the engine only (a guardrail, an
 * `approval` node, a gated transition), never by a public route, so a test
 * with no producer in reach seeds one here and answers it through REST.
 */
export const openApproval = (
  args: Partial<OpenApprovalArgs> & { projectId: number }
): Promise<HeldApproval> => {
  return openApprovalDecision({
    source: { type: 'generation', id: 'gen_seedgeneration0' },
    proposedAction: {
      toolId: 'tool_seedtool00000',
      arguments: { amount: 500 },
    },
    expiresInSeconds: 3600,
    ...args,
  });
};

/** Whether a message to the model is the outcome of a held call. */
export const isOutcome = (message?: {
  role?: string;
  content?: unknown;
}): boolean => {
  return (
    message?.role === 'tool' &&
    /"status":"(approved|rejected|expired)","decision_id"/.test(
      String(message.content)
    )
  );
};

/** Whether a request to the model ends in the outcome of a held call. */
export const tellsOutcome = (request: {
  messages?: Array<{ role?: string; content?: unknown }>;
}): boolean => {
  return isOutcome(request.messages?.at(-1));
};

/** The `approval` answer body `POST /decisions/{decision_id}/answer` takes. */
export const approvalAnswer = (args: {
  approved: boolean;
  reason?: string;
  arguments?: unknown;
  tool_context?: unknown;
}) => {
  return {
    answers: [
      {
        name: 'approval',
        approved: args.approved,
        ...(args.reason !== undefined ? { reason: args.reason } : {}),
        ...(args.arguments != null ? { arguments: args.arguments } : {}),
      },
    ],
    ...(args.tool_context !== undefined
      ? { tool_context: args.tool_context }
      : {}),
  };
};

export const approveDecision = (args: {
  token: string;
  id: string;
  arguments?: unknown;
  tool_context?: unknown;
}) => {
  return authenticatedTestClient(args.token)
    .post(`/api/v1/decisions/${args.id}/answer`)
    .send(
      approvalAnswer({
        approved: true,
        arguments: args.arguments,
        tool_context: args.tool_context,
      })
    );
};

export const rejectDecision = (args: {
  token: string;
  id: string;
  reason?: string;
}) => {
  return authenticatedTestClient(args.token)
    .post(`/api/v1/decisions/${args.id}/answer`)
    .send(approvalAnswer({ approved: false, reason: args.reason }));
};

/**
 * Settles as `expired` every pending decision past `expires_at`, as the queue
 * does. A test that moves a decision's `expires_at` moves its item's with it.
 */
export const expireDueDecisions = async (args?: { now?: Date }) => {
  await db.sequelize.query(
    `UPDATE queue_items q SET available_at = d.expires_at
       FROM decisions d
      WHERE q.queue = '${decisionExpiries.name}'
        AND d.public_id = q.payload->>'decision_id'`
  );
  return drainQueue({ queue: decisionExpiries, now: args?.now });
};
