# Common Instructions

ttoss ecosystem conventions: https://ttoss.dev/ttoss-instructions.txt

## Code style

- Functions take one `args` object: `const fn = (args: { a: string }) => …`.
- Prefer functions over classes.
- kebab-case folders, camelCase files/variables/functions, PascalCase types,
  UPPER_SNAKE constants, `<file>.test.ts` for tests.
- Comment only for a non-obvious why (hidden constraint, invariant,
  workaround), stated as `no-history.md` says. No restated or commented-out
  code, in every package and in tests.
- Lint a file: `pnpm eslint --fix path/to/file`.
- **Module ceiling: 400 code lines** (`max-lines` in `eslint.config.js`; blanks
  and comments not counted). Over it, split the module; never disable the rule
  inline or add to `MAX_LINES_EXEMPT` there.
- **Every migration keeps the previous release working, and every expand is
  contracted in the next release:** `.claude/rules/postgresdb.md`, first
  section.
- Docs are English, for developers: concise, code over prose.

Cutting or merging a release: read `.claude/rules/release.md` first.
