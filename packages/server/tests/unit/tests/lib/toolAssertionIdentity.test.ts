import { toolAssertionIdentityOf } from 'src/lib/toolAssertionIdentity';
import type { ToolExecutionMeter } from 'src/lib/usageToolRecording';

/** Direct: over REST a missing project is refused before a tool is called. */
describe('toolAssertionIdentityOf', () => {
  test('signs nothing for a project that is gone', async () => {
    const meter = {
      projectId: 2_000_000_000,
      toolId: 'tool_gone',
      attribution: {},
    } as ToolExecutionMeter;

    await expect(
      toolAssertionIdentityOf({ meter, forwardPrincipal: false })
    ).rejects.toThrow('Tool project 2000000000 does not exist.');
  });
});
