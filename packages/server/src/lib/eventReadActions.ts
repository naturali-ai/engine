import type { NaturaliEngineResourceType } from './naturaliEngineEvents';
import { USAGE_THRESHOLD_TYPE } from './srnRegistry';

/**
 * The action that reads the resource an event is about, keyed by the event's
 * resource type. A subscriber acting under its own policies receives an event
 * only when they allow this action on the event's resource, so it never learns
 * of a resource its identity cannot see.
 */
export const EVENT_READ_ACTIONS: Readonly<
  Record<NaturaliEngineResourceType, string>
> = {
  action_stop: 'supervisions:GetActionStop',
  agent: 'agents:GetAgent',
  audit: 'audit:GetAuditEntry',
  channel: 'channels:GetChannel',
  conversation: 'conversations:GetConversation',
  conversation_message: 'conversations:GetConversation',
  decision: 'deciders:GetDecision',
  document: 'documents:GetDocument',
  eval_run: 'evaluations:GetEvalRun',
  exception: 'exceptions:GetException',
  file: 'files:GetFile',
  generation: 'generations:GetGeneration',
  guardrail: 'guardrails:GetGuardrail',
  legal_hold: 'supervisions:GetLegalHold',
  memory: 'memories:GetMemory',
  observation: 'observations:GetObservation',
  subscription: 'subscriptions:GetSubscription',
  supervision: 'supervisions:GetSupervision',
  oauth_connection: 'oauth-connections:GetOauthConnection',
  orchestration_run: 'orchestrations:GetRun',
  plan: 'plans:GetPlan',
  project: 'projects:GetProject',
  quota: 'quotas:GetQuota',
  session: 'agents:GetSession',
  spend_binding: 'spend-bindings:GetSpendBinding',
  task: 'tasks:GetTask',
  trace: 'traces:GetTrace',
  [USAGE_THRESHOLD_TYPE]: 'usage:ListThresholds',
};
