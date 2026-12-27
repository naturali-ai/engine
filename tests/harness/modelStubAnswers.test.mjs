// What tests/mocks/modelStub.mjs answers in text, whole and streamed.
//
// Run: pnpm run test:harness
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  chat,
  choiceOf,
  forced,
  startModelStub,
  textOf,
  tool,
  user,
} from './modelStubClient.mjs';

startModelStub();

const WEATHER = tool({
  name: 'get_weather',
  properties: { cityName: { type: 'string' } },
  required: ['cityName'],
});
describe('modelStub — text answers', () => {
  test('the same request gets the same answer and usage', async () => {
    const body = { messages: [user('Name one use for a paperclip.')] };
    const [a, b] = await Promise.all(
      [chat(body), chat(body)].map(async (res) => {
        return (await res).json();
      })
    );
    assert.equal(a.choices[0].message.content, b.choices[0].message.content);
    assert.match(a.choices[0].message.content, /paperclip/);
    assert.deepEqual(a.usage, b.usage);
    assert.ok(a.usage.prompt_tokens > 0 && a.usage.completion_tokens > 0);
    assert.equal(
      a.usage.total_tokens,
      a.usage.prompt_tokens + a.usage.completion_tokens
    );
  });

  test('a longer prompt costs more prompt tokens', async () => {
    const tokens = async (content) => {
      const res = await chat({ messages: [user(content)] });
      return (await res.json()).usage.prompt_tokens;
    };
    assert.ok((await tokens('a'.repeat(400))) > (await tokens('a')));
  });

  test('max_tokens cuts the answer', async () => {
    const choice = await choiceOf({
      messages: [user('Tell me about paperclips and their many uses')],
      max_tokens: 2,
    });
    assert.equal(choice.finish_reason, 'length');
  });
});

describe('modelStub — answers the prompt dictates', () => {
  test('an exact reply is given exactly', async () => {
    assert.equal(
      await textOf({
        messages: [user('Reply with the single word: grouped.')],
      }),
      'grouped'
    );
    assert.equal(
      await textOf({ messages: [user('Reply with exactly: It works')] }),
      'It works'
    );
    assert.equal(
      await textOf({
        messages: [
          {
            role: 'system',
            content: "Repeat the user's last message exactly. No extra words.",
          },
          user([{ type: 'text', text: 'smoke-test-project' }]),
        ],
      }),
      'smoke-test-project'
    );
  });

  test('"then add:" in the instructions ends the answer', async () => {
    const answer = await textOf({
      messages: [
        {
          role: 'system',
          content: 'Answer briefly, then add: For help, contact a@b.co',
        },
        user('When is my invoice issued?'),
      ],
    });
    assert.match(answer, /For help, contact a@b\.co$/);
  });

  test('a JSON template in the prompt is filled', async () => {
    const title = await textOf({
      messages: [
        {
          role: 'system',
          content:
            'Return ONLY compact JSON matching {"title":"..."}. No prose.',
        },
        user('theme: "the sea"'),
      ],
    });
    assert.equal(typeof JSON.parse(title).title, 'string');

    const verdict = await textOf({
      messages: [
        user(
          'Score the draft. Reply with only JSON: {"score": <1, 0.5 or 0>, "reasoning": "<one sentence>"}. Draft: sorry!'
        ),
      ],
    });
    assert.equal(JSON.parse(verdict).score, 1);
    assert.notEqual(JSON.parse(verdict).reasoning, '');
  });
});

describe('modelStub — facts', () => {
  test('a JSON array of facts holds what the user stated', async () => {
    const extract = (transcript) => {
      return textOf({
        messages: [
          user(
            `Extract facts.\nRespond with a JSON array of strings and nothing else.\n\nConversation:\n${transcript}`
          ),
        ],
      });
    };
    assert.deepEqual(
      JSON.parse(await extract('user: Alice moved.\nassistant: Noted.')),
      ['Alice moved.']
    );
    assert.deepEqual(JSON.parse(await extract('user: Who is she?')), []);
  });

  test('facts asked for as an object schema are that object, holding what the user stated', async () => {
    const facts = await textOf({
      messages: [
        user(
          'Extract facts.\nRespond with a JSON object whose "facts" is a JSON array of strings.\n\nConversation:\nuser: Alice moved.\nassistant: Noted.'
        ),
      ],
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: 'memory_facts',
          schema: {
            type: 'object',
            properties: { facts: { type: 'array', items: { type: 'string' } } },
            required: ['facts'],
          },
        },
      },
    });
    assert.deepEqual(JSON.parse(facts), { facts: ['Alice moved.'] });
  });
});

describe('modelStub — streaming', () => {
  const frames = async (body) => {
    const res = await chat({ stream: true, ...body });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/event-stream/);
    const data = (await res.text())
      .split('\n\n')
      .filter(Boolean)
      .map((frame) => {
        assert.match(frame, /^data: /);
        return frame.slice('data: '.length);
      });
    assert.equal(data.pop(), '[DONE]');
    return data.map((frame) => {
      return JSON.parse(frame);
    });
  };

  test('text arrives in several deltas that join to the plain answer', async () => {
    const body = { messages: [user('Name one use for a paperclip.')] };
    const chunks = await frames(body);
    const deltas = chunks.flatMap((chunk) => {
      return chunk.choices[0].delta.content ?? [];
    });
    assert.ok(deltas.length > 1);
    assert.equal(deltas.join(''), await textOf(body));
    assert.equal(chunks.at(-1).choices[0].finish_reason, 'stop');
  });

  test('usage closes the stream only when asked', async () => {
    const chunks = await frames({
      messages: [user('hello')],
      stream_options: { include_usage: true },
    });
    assert.deepEqual(chunks.at(-1).choices, []);
    assert.ok(chunks.at(-1).usage.total_tokens > 0);
  });

  test('a tool call is one indexed delta', async () => {
    const chunks = await frames({
      messages: [user('weather in Paris')],
      tools: [WEATHER],
      tool_choice: forced('get_weather'),
    });
    const [call] = chunks.flatMap((chunk) => {
      return chunk.choices[0].delta.tool_calls ?? [];
    });
    assert.equal(call.index, 0);
    assert.equal(call.function.name, 'get_weather');
    assert.equal(chunks.at(-1).choices[0].finish_reason, 'tool_calls');
  });
});
