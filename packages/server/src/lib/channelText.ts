/** Where a text over the limit is best cut: a paragraph, a line, then a word. */
const BREAKS = ['\n\n', '\n', ' '] as const;

const cutAt = (args: { text: string; limit: number }): number => {
  const { limit, text } = args;
  const head = text.slice(0, limit + 1);
  for (const separator of BREAKS) {
    const at = head.lastIndexOf(separator);
    // A break in the first half leaves a part too short to read well.
    if (at >= limit / 2) return at;
  }
  // Never between the halves of one character.
  const splitsPair = /[\uD800-\uDBFF]/.test(text[limit - 1] ?? '');
  return splitsPair ? limit - 1 : limit;
};

/** The text in parts of at most `limit` characters, in order. */
export const splitText = (args: { text: string; limit: number }): string[] => {
  const parts: string[] = [];
  let rest = args.text.trim();
  while (rest.length > args.limit) {
    const cut = cutAt({ text: rest, limit: args.limit });
    parts.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  return rest ? [...parts, rest] : parts;
};
