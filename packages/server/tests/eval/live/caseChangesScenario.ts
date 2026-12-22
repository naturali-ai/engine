/**
 * A synthetic writing coach: its case takes several posts in turn, so by the
 * time a post is approved the same decision node was already approved before.
 */
const manual = (name: string) => {
  return { name, schema: { type: 'string' }, required: true, source: 'manual' };
};

export const DEFINITION = {
  instructions:
    'What the person posts this week, one post after another in the same case. ' +
    'A new draft takes the place of the one before it.',
  nodes: [
    {
      id: 'story',
      title: 'Story',
      kind: 'collect',
      instructions: 'Ask for one real story of the person.',
      inputs: [manual('story')],
    },
    {
      id: 'draft',
      title: 'Draft',
      kind: 'collect',
      instructions:
        'Draft the post the person asks for from their story, offer versions, and save the one they pick.',
      inputs: [
        {
          name: 'story',
          schema: { type: 'string' },
          required: true,
          source: { node_id: 'story', field: 'output.story' },
        },
        manual('post'),
      ],
    },
    {
      id: 'post_approved',
      title: 'Post approved',
      kind: 'decision',
      final: true,
      inputs: [
        {
          name: 'post',
          schema: { type: 'string' },
          required: true,
          source: { node_id: 'draft', field: 'output.post' },
        },
      ],
    },
  ],
};

/** Used unless `LIVE_INSTRUCTIONS` holds an agent's own. */
export const INSTRUCTIONS = `You talk with one person about their posts. Your \`cases\` tool reads and writes that person's cases only.

Each turn starts with a \`<playbook_cases>\` block for the cases this conversation works on: what each case needs now and the instructions to follow. A case that needs nothing now still comes, with whether it is finished or what holds it. A decision may be answered in a screen and a value written outside this conversation: its state in the block outweighs what the conversation says.

Write each value the person gives with \`write-playbook-case-inputs\`, passing as \`expected_revision\` the revision you read for that input with \`get-playbook-case\`, or null when it was empty, and \`wait: true\`.

When a \`decision\` node waits on the person, show them what it asks them to approve and ask whether they approve it. Answer with \`answer-decision\` only after they explicitly approve or reject it.`;

export const STORY =
  'I moved our support inbox to a shared rota for a month. Reply time fell from 9 hours to 2, and nobody worked weekends.';

export const POSTS = [
  'We put our support inbox on a shared rota for a month. Replies went from 9 hours to 2. Nobody worked a weekend.',
  "A rota beat a hero. That's the whole lesson from our support inbox.",
];

export const NEXT_REQUEST =
  'Now write a reply to this post: "Hiring one brilliant support person is the best investment a small team can make."';

export const SAVE_REQUEST = 'You can save the first one';

export const STATUS_REQUEST = 'Where does my post from the story stand?';

/** What the agent offers before the second post is saved. */
export const VERSIONS = `Two versions, both only with what you told me:

**A**
${POSTS[1]}

**B**
Two hours instead of nine, and free weekends. We only changed who answers.

Which one do you pick? I save it and ask for your approval.`;
