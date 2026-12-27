// A completion whose reply the engine parses as JSON asks the provider for that
// shape as structured output through `completeJsonReply` (`lib/jsonReplyOutput.ts`):
// left to the prompt's wording, a small model answers with invalid JSON, and a
// model that refuses a schema is asked again without one.
// Run: pnpm run test:harness
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseSource, ts } from './typescript.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const srcDir = path.join(repoRoot, 'packages/server/src');

const COMPLETION_CALLS = new Set(['generateText', 'generateTextWithDeltas']);
const HELPER = 'completeJsonReply';
const HELPER_FILE = 'lib/jsonReplyOutput.ts';

/** `<file>` → why its completions' text is not parsed by the engine. */
const UNPARSED_TEXT = {
  'lib/agentNonStreamGeneration.ts':
    "an agent turn: its text is the agent's answer, constrained by the agent's own output_schema",
  'lib/chats.ts': 'a chat completion: its text is relayed to the caller',
};

const propertyNamed = (literal, name) => {
  return literal.properties.find((property) => {
    return (
      (ts.isPropertyAssignment(property) ||
        ts.isShorthandPropertyAssignment(property)) &&
      ts.isIdentifier(property.name) &&
      property.name.text === name
    );
  });
};

/** The `complete` callback of a `completeJsonReply({ … })` call, if `node` is one. */
const helperCallback = (node) => {
  if (
    !ts.isArrowFunction(node) ||
    !ts.isPropertyAssignment(node.parent) ||
    !ts.isIdentifier(node.parent.name) ||
    node.parent.name.text !== 'complete'
  ) {
    return undefined;
  }
  const call = node.parent.parent.parent;
  return call &&
    ts.isCallExpression(call) &&
    ts.isIdentifier(call.expression) &&
    call.expression.text === HELPER
    ? node
    : undefined;
};

/** Whether `output` passes the spec its enclosing `completeJsonReply` callback receives. */
const passesHelperOutput = ({ node, output }) => {
  const name = ts.isShorthandPropertyAssignment(output)
    ? output.name.text
    : ts.isIdentifier(output.initializer)
      ? output.initializer.text
      : undefined;
  for (let parent = node.parent; parent; parent = parent.parent) {
    const callback = helperCallback(parent);
    if (callback) {
      const [param] = callback.parameters;
      return Boolean(
        name && param && ts.isIdentifier(param.name) && param.name.text === name
      );
    }
  }
  return false;
};

/** Each completion call in `source` that is not run by `completeJsonReply` with its spec. */
export const unconstrainedCompletions = ({ file, source }) => {
  const found = [];
  const visit = (node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      COMPLETION_CALLS.has(node.expression.text)
    ) {
      const [options] = node.arguments;
      const output =
        options && ts.isObjectLiteralExpression(options)
          ? propertyNamed(options, 'output')
          : undefined;
      if (!output || !passesHelperOutput({ node, output })) {
        found.push(node.expression.text);
      }
    }
    node.forEachChild(visit);
  };
  visit(parseSource({ file, source }));
  return found;
};

/** Whether `source` writes a `responseFormat` property of its own. */
const buildsResponseFormat = ({ file, source }) => {
  let found = false;
  const visit = (node) => {
    if (
      ts.isPropertyAssignment(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'responseFormat'
    ) {
      found = true;
    }
    node.forEachChild(visit);
  };
  visit(parseSource({ file, source }));
  return found;
};

const sourceFiles = fs
  .readdirSync(srcDir, { recursive: true })
  .filter((entry) => {
    return entry.endsWith('.ts');
  })
  .sort()
  .map((file) => {
    return {
      file,
      source: fs.readFileSync(path.join(srcDir, file), 'utf-8'),
    };
  });

describe('engine-parsed completions', () => {
  test('a completion call not run by completeJsonReply with its spec is flagged', () => {
    const source = [
      "import { generateText } from 'ai';",
      'const a = await generateText({ model, prompt });',
      'const b = await generateText({ model, prompt, output: Output.text() });',
      "const c = await generateText({ model, prompt, output: jsonReplyOutput({ name: 'x', schema }) });",
      'const d = await generateText(options);',
      "const e = await completeJsonReply({ name: 'x', schema, complete: (spec) => generateText({ model, prompt, output: other }) });",
      "const f = await completeJsonReply({ name: 'x', schema, complete: (output) => generateText({ model, prompt, output }) });",
      "const g = await completeJsonReply({ name: 'x', schema, complete: (spec) => { return generateText({ model, prompt, output: spec }); } });",
    ].join('\n');
    assert.deepEqual(unconstrainedCompletions({ file: 'x.ts', source }), [
      'generateText',
      'generateText',
      'generateText',
      'generateText',
      'generateText',
    ]);
  });

  test(`every completion outside the unparsed list runs through ${HELPER}`, () => {
    const offenders = sourceFiles
      .filter(({ file }) => {
        return !Object.hasOwn(UNPARSED_TEXT, file);
      })
      .filter((entry) => {
        return unconstrainedCompletions(entry).length > 0;
      })
      .map(({ file }) => {
        return file;
      });
    assert.deepEqual(offenders, []);
  });

  test('every unparsed-list entry still makes a completion call', () => {
    const calling = sourceFiles
      .filter(({ file, source }) => {
        return (
          Object.hasOwn(UNPARSED_TEXT, file) &&
          unconstrainedCompletions({ file, source }).length > 0
        );
      })
      .map(({ file }) => {
        return file;
      });
    assert.deepEqual(calling, Object.keys(UNPARSED_TEXT).sort());
  });

  test(`only ${HELPER_FILE} builds a responseFormat`, () => {
    assert.deepEqual(
      sourceFiles.filter(buildsResponseFormat).map(({ file }) => {
        return file;
      }),
      [HELPER_FILE]
    );
  });
});
