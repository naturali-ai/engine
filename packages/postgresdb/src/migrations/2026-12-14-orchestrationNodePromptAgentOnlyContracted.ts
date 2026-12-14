import { defineMigration } from '@ttoss/postgresdb';

import {
  dropStrayPrompts,
  strayPromptCount,
} from './2026-12-13-orchestrationNodePromptAgentOnly';

/**
 * contract-of: 2026-12-13-orchestration-node-prompt-agent-only
 *
 * Drops `prompt` from the non-agent nodes the previous release wrote while
 * the expand deployed.
 */
export const orchestrationNodePromptAgentOnlyContracted = defineMigration({
  name: '2026-12-14-orchestration-node-prompt-agent-only-contracted',
  description:
    'Reruns the drop of `prompt` from non-agent nodes in stored orchestration graphs and versions.',
  isApplied: async (context) => {
    return (await strayPromptCount(context)) === 0;
  },
  up: async (context) => {
    await dropStrayPrompts(context);
  },
});
