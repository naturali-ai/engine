import { conversationTagCheck } from 'src/rest/v1/conversationHelpers';

describe('conversationTagCheck', () => {
  test('returns base context when conversation has no tags', () => {
    const conversation = {
      id: 'conv_1',
      project_id: 'proj_1',
      tags: null,
    } as never;
    const check = conversationTagCheck(conversation);
    expect(check).toEqual({
      context: { 'iam:ResourceType': 'conversation' },
      systemTagBags: [{}],
    });
  });

  test('includes resource tags when conversation has tags', () => {
    const conversation = {
      id: 'conv_1',
      project_id: 'proj_1',
      tags: { env: 'prod', team: 'backend' },
    } as never;
    const ctx = conversationTagCheck(conversation).context;
    expect(ctx['iam:ResourceType']).toBe('conversation');
    expect(ctx['iam:ResourceTag/env']).toBe('prod');
    expect(ctx['iam:ResourceTag/team']).toBe('backend');
  });
});
