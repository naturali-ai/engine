import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';

const srcDir = fileURLToPath(
  new URL('../../packages/server/src', import.meta.url)
);

/** Posts, and stores what it is about to post first. */
const WORKER = 'lib/channelDeliveries.ts';

/** Writes an answer in the transaction that settles what it answers. */
const ANSWERS = 'lib/channelAnswers.ts';

const channelSources = () => {
  return fs
    .readdirSync(srcDir, { recursive: true })
    .map((entry) => {
      return entry.split(path.sep).join('/');
    })
    .filter((file) => {
      return file.endsWith('.ts');
    })
    .map((file) => {
      const source = fs.readFileSync(path.join(srcDir, file), 'utf8');
      return { file, text: stripComments(source) };
    });
};

/** Reads a kind's surface: only such a module can call what posts. */
const HOLDS_A_SURFACE =
  /\b(ChannelSurface|ChannelDefinition|surfaceNamed|definitionOf|channelDefinition|listChannelDefinitions)\b/;

/** A call, a bare reference or a destructuring of what sends to the provider. */
const SENDS =
  /\.\s*(post|react|prepare)\b\s*\??\.?\s*\(|\{[^{}]*\b(post|react|prepare)\b[^{}]*\}\s*=/;

const posting = (sources) => {
  return sources
    .filter(({ text }) => {
      const sent = text.replace(/\b\w*[rR]outer\.\w+\(/g, '');
      return HOLDS_A_SURFACE.test(sent) && SENDS.test(sent);
    })
    .map(({ file }) => {
      return file;
    });
};

const filesMatching = (args) => {
  return args.sources
    .filter(({ text }) => {
      return args.pattern.test(text);
    })
    .map(({ file }) => {
      return file;
    });
};

/**
 * An answer reaches a contact one way: written with what it answers, queued in
 * the same commit, and posted by the worker that resends it. A post anywhere
 * else is lost with its process.
 */
describe('channel delivery', () => {
  const sources = channelSources();

  test('only the delivery worker sends to a provider', () => {
    assert.deepEqual(posting(sources), [WORKER]);
  });

  test('an answer is written only with the outcome it settles', () => {
    assert.deepEqual(
      filesMatching({
        sources,
        pattern: /\bChannelDelivery\.(create|bulkCreate|upsert)\(/,
      }),
      [ANSWERS]
    );
  });

  test('an event is stored only with what handles it', () => {
    assert.deepEqual(
      filesMatching({
        sources,
        pattern: /\bChannelInbound\.(create|bulkCreate|upsert)\(/,
      }),
      ['lib/channelContinuations.ts', 'lib/channelInbound.ts']
    );
    for (const { file, text } of sources) {
      if (!/\bChannelInbound\.bulkCreate\(/.test(text)) continue;
      assert.match(text, /\b(enqueue|enqueueTurn)\(/, `${file} queues it`);
    }
  });

  test('a dialogue is taken only with the erasure of what it held', () => {
    assert.deepEqual(
      filesMatching({
        sources,
        pattern: /\bChannelConversation\s*\.\s*destroy\(/,
      }),
      // An actor's deletion takes the sessions of the dialogues it was minted for.
      ['lib/actorDeletion.ts', 'lib/channelErasure.ts']
    );
  });

  test('a refusal keeps what the provider said: its meta is built in one place', () => {
    assert.deepEqual(
      filesMatching({ sources, pattern: /\bprovider_status:/ }),
      ['lib/providerRefusal.ts']
    );
  });

  test('a post outside the worker is caught, called or taken out', () => {
    const holds = "import type { ChannelSurface } from './channelDefinition';";
    assert.deepEqual(
      posting([
        { file: 'a.ts', text: `${holds} await surface.post({ payload });` },
        { file: 'b.ts', text: `${holds} await surface.react?.({ emoji });` },
        { file: 'c.ts', text: `${holds} const { post } = surface;` },
        { file: 'd.ts', text: 'router.post(path, handler);' },
      ]),
      ['a.ts', 'b.ts', 'c.ts']
    );
  });
});
