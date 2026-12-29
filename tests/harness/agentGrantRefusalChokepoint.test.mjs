import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const srcDir = path.join(repoRoot, 'packages/server/src');

/** Source with comments dropped, so prose naming a symbol is not a hit. */
const code = (entry) => {
  return stripComments(fs.readFileSync(path.join(srcDir, entry), 'utf-8'));
};

const sourceFiles = fs
  .readdirSync(srcDir, { recursive: true })
  .filter((entry) => {
    return entry.endsWith('.ts');
  });

const filesMatching = (pattern) => {
  return sourceFiles
    .filter((entry) => {
      return pattern.test(code(entry));
    })
    .sort();
};

const CHOKEPOINT = 'lib/agentGrantRefusals.ts';

const crosses = (entry) => {
  return /\brunAgentToolCall\(/.test(code(entry));
};

/**
 * A tool call refused under an agent's grant is filed by `runAgentToolCall`
 * (`lib/agentGrantRefusals.ts`), which every path running an agent's tool call
 * crosses: the turn's tool set, a call run after an approval decision and a
 * guardrail's context tool.
 */
describe('agent grant refusal chokepoint', () => {
  test('only the chokepoint files an agent_grant_refused exception', () => {
    assert.deepEqual(filesMatching(/'agent_grant_refused'/), [
      CHOKEPOINT,
      // The kind's declaration and default severity.
      'lib/exceptions.ts',
    ]);
  });

  test("every file carrying an agent's grant runs its calls through the chokepoint", () => {
    // A file whose calls run inside a path that crosses the chokepoint there.
    const CROSSES_IN = {
      'lib/agentGenerationContext.ts': 'lib/agentToolSurface.ts',
      'lib/agentGenerationRecovery.ts': 'lib/agentToolSurface.ts',
      'lib/agentKnowledge.ts': 'lib/agentToolSurface.ts',
      'lib/agentToolGuardrail.ts': 'lib/guardrailContext.ts',
      'lib/agentToolResolver.ts': 'lib/agentToolSurface.ts',
      'lib/agentToolResolverExternalTools.ts': 'lib/agentToolSurface.ts',
      'lib/guardrailDryRun.ts': 'lib/guardrailContext.ts',
      'lib/mcpTransport.ts': 'lib/agentToolSurface.ts',
      'lib/orchestrationToolGuardrail.ts': 'lib/guardrailContext.ts',
      'lib/queuedTurn.ts': 'lib/agentToolSurface.ts',
      'lib/toolCallGuardrail.ts': 'lib/guardrailContext.ts',
      'lib/tools.ts': 'lib/agentToolApprovalContinuation.ts',
      'lib/toolsCall.ts': 'lib/agentToolApprovalContinuation.ts',
      'lib/toolsCallDispatch.ts': 'lib/agentToolApprovalContinuation.ts',
    };
    // A file that carries the grant and runs no tool call of the agent, and why.
    const NOT_A_TOOL_CALL = {
      'lib/generationInputMessages.ts':
        "resolves a turn's messages as the caller",
      'lib/messageContent.ts': "resolves a turn's messages as the caller",
      'lib/turnAuthority.ts': 'builds the authority a call runs under',
    };

    const carriers = filesMatching(/\bagentAuthority\s*(?::|,|\})/);
    const unanswered = carriers.filter((entry) => {
      if (entry in NOT_A_TOOL_CALL) return false;
      return !crosses(CROSSES_IN[entry] ?? entry);
    });
    assert.deepEqual(unanswered, []);

    const stale = [
      ...Object.keys(CROSSES_IN),
      ...Object.keys(NOT_A_TOOL_CALL),
    ].filter((entry) => {
      return !carriers.includes(entry);
    });
    assert.deepEqual(stale, []);
  });

  test('every tool turned into its error answer crossed the chokepoint first', () => {
    // A refusal answered as a result before the chokepoint is never filed.
    const answering = filesMatching(/\btoolErrorAnswer\(/).filter((entry) => {
      return entry !== 'lib/toolErrorRelay.ts';
    });
    assert.deepEqual(
      answering.filter((entry) => !crosses(entry)),
      []
    );
  });
});
