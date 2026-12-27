// The fenced blocks of a tutorial page, each with where it sits: its `## `
// section, the `<TabItem>` it is in and how deep in `<Tabs>`. The one reading
// of a page's layout every tutorial check shares.

const fenceOf = (line) => {
  return line.match(/^\s*```(\S*)\s*$/);
};

/** The non-blank line above `index`, trimmed, or `''`. */
const lineAbove = (lines, index) => {
  let j = index - 1;
  while (j >= 0 && lines[j].trim() === '') j--;
  return j >= 0 ? lines[j].trim() : '';
};

/** Follows sections, tabs and tab groups on a line outside any fence. */
const followLayout = (layout, line) => {
  if (/^##\s/.test(line)) layout.section++;
  const item = line.match(/<TabItem\s+value="([^"]+)"/);
  if (item) layout.tab = item[1];
  if (/<\/TabItem>/.test(line)) layout.tab = null;
  if (/<Tabs[\s>]/.test(line)) layout.tabsDepth++;
  if (/<\/Tabs>/.test(line)) layout.tabsDepth--;
};

/**
 * Every fence on the page, in order: `{ lang, start, end, body, above,
 * section, tab, tabsDepth }`. `start` and `end` are the 0-based lines of the
 * opening and closing fence; `body` the lines between.
 */
export const tutorialFences = (args) => {
  const lines = args.markdown.split('\n');
  const layout = { section: 0, tab: null, tabsDepth: 0 };
  const fences = [];
  for (let i = 0; i < lines.length; i++) {
    const open = fenceOf(lines[i]);
    if (!open) {
      followLayout(layout, lines[i]);
      continue;
    }
    const body = [];
    let end = i + 1;
    while (end < lines.length && !/^\s*```\s*$/.test(lines[end])) {
      body.push(lines[end]);
      end++;
    }
    fences.push({
      lang: open[1],
      start: i,
      end,
      body,
      above: lineAbove(lines, i),
      ...layout,
    });
    i = end;
  }
  return fences;
};
