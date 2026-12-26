// What a tutorial page states as output, and whether a step asserts it.
//
// The forms, after the page's first CLI command:
// - `block`: a fence that is not bash, in the CLI tab after its bash block, or
//   outside the tabs; it is tied to the last CLI bash block of its section.
// - `comment`: a comment in a CLI bash block that shows a value (`# {…}`,
//   `# […]`, `# "…"`, `# NAME: value`, `# Expected …`); tied to its own block.
// A tied bash block asserts with `jq -e` or a status annotation (`# → 403`,
// `# → expect-fail`). `{/* model-written: <reason> */}` above a fence marks
// output a model writes. A fence nothing classifies is a finding.

export const MODEL_WRITTEN_MARKER = /^\{\/\* model-written: \S.* \*\/\}$/;

const ASSERTION =
  /\bjq\s+(?:-\w+\s+)*-e\b|^\s*# → (?:[45]\d\d|expect-fail)\s*$/m;
const VALUE_COMMENT = /^\s*#\s*(?:[[{"]|[A-Z][A-Z0-9_]*:\s|Expected\b)/;
const NO_CLAIM_LANGS = new Set(['mermaid']);

const fenceOf = (line) => {
  return line.match(/^\s*```(\S*)\s*$/);
};

/** The marker on the non-blank line above `index`, if any. */
const markedAbove = (lines, index) => {
  let j = index - 1;
  while (j >= 0 && lines[j].trim() === '') j--;
  return j >= 0 && MODEL_WRITTEN_MARKER.test(lines[j].trim());
};

/** Reads the fence opening at `start`: its language, body and closing line. */
const readFence = (lines, start, lang) => {
  const body = [];
  let end = start + 1;
  while (end < lines.length && !/^\s*```\s*$/.test(lines[end])) {
    body.push(lines[end]);
    end++;
  }
  return { lang, start, end, body, marked: markedAbove(lines, start) };
};

/** A CLI bash block: it becomes the tied step and yields its value comments. */
const commandOutputs = (state, fence) => {
  state.seenCommand = true;
  state.tied = fence.body.join('\n');
  const asserted = ASSERTION.test(state.tied);
  return fence.body.flatMap((text, k) => {
    if (!VALUE_COMMENT.test(text) || /^\s*# →/.test(text)) return [];
    return [
      {
        line: fence.start + 2 + k,
        form: 'comment',
        covered: asserted || fence.marked,
      },
    ];
  });
};

const fenceOutputs = (state, fence) => {
  if (state.tab === 'cli' && fence.lang === 'bash') {
    return commandOutputs(state, fence);
  }
  const statesHere =
    state.tab === 'cli' || (state.tab === null && state.tabsDepth === 0);
  if (!state.seenCommand || !statesHere || NO_CLAIM_LANGS.has(fence.lang)) {
    return [];
  }
  return [
    {
      line: fence.start + 1,
      form: 'block',
      covered:
        fence.marked || (state.tied !== null && ASSERTION.test(state.tied)),
      untied: state.tied === null,
    },
  ];
};

/** Follows sections, tabs and tab groups on a line outside any fence. */
const followLayout = (state, line) => {
  if (/^##\s/.test(line)) state.tied = null;
  const item = line.match(/<TabItem\s+value="([^"]+)"/);
  if (item) state.tab = item[1];
  if (/<\/TabItem>/.test(line)) state.tab = null;
  if (/<Tabs[\s>]/.test(line)) state.tabsDepth++;
  if (/<\/Tabs>/.test(line)) state.tabsDepth--;
};

const toFinding = (output) => {
  return {
    line: output.line,
    form: output.form,
    reason: output.untied
      ? 'no CLI step in its section to assert it'
      : 'no `jq -e` or status annotation in its step',
  };
};

/**
 * Every stated output on the page with whether it is covered. `findings` are
 * the uncovered ones, each `{ line, form, reason }` (1-based line).
 */
export const scanStatedOutputs = (args) => {
  const lines = args.markdown.split('\n');
  const state = { tab: null, tabsDepth: 0, seenCommand: false, tied: null };
  const outputs = [];
  for (let i = 0; i < lines.length; i++) {
    const fence = fenceOf(lines[i]);
    if (!fence) {
      followLayout(state, lines[i]);
      continue;
    }
    const read = readFence(lines, i, fence[1]);
    outputs.push(...fenceOutputs(state, read));
    i = read.end;
  }
  const findings = outputs
    .filter((o) => {
      return !o.covered;
    })
    .map(toFinding);
  return { outputs, findings };
};
