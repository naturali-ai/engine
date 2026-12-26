// The embeddings of tests/mocks/modelStub.mjs, and what it refuses.
//
// Run: pnpm run test:harness
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  callsOf,
  chat,
  CHAT_MODEL,
  EMBEDDING_MODEL,
  forced,
  get,
  logged,
  post,
  startModelStub,
  tool,
  user,
} from './modelStubClient.mjs';

startModelStub();

const WEATHER = tool({
  name: 'get_weather',
  properties: { cityName: { type: 'string' } },
  required: ['cityName'],
});
const refused = async (res, status, pattern) => {
  assert.equal(res.status, status);
  assert.match((await res.json()).error.message, pattern);
};

describe('modelStub — embeddings', () => {
  const embed = async (input, extra = {}) => {
    const res = await post('/v1/embeddings', {
      model: EMBEDDING_MODEL,
      input,
      ...extra,
    });
    const json = await res.json();
    assert.equal(res.status, 200, JSON.stringify(json));
    return json;
  };
  const dot = (a, b) => {
    return a.reduce((sum, value, i) => {
      return sum + value * b[i];
    }, 0);
  };

  test('each input gets one unit vector of the deployed width', async () => {
    const { data, usage } = await embed(['alpha', 'beta']);
    assert.deepEqual(
      data.map(({ index, embedding }) => {
        return [index, embedding.length];
      }),
      [
        [0, 1024],
        [1, 1024],
      ]
    );
    assert.ok(Math.abs(dot(data[0].embedding, data[0].embedding) - 1) < 1e-9);
    assert.ok(usage.prompt_tokens > 0);
  });

  test('the same text gets the same vector, at any asked width', async () => {
    const [a, b] = [await embed('alpha'), await embed('alpha')];
    assert.deepEqual(a.data, b.data);
    const narrow = await embed('alpha', { dimensions: 64 });
    assert.equal(narrow.data[0].embedding.length, 64);
  });

  test('related texts score above unrelated ones', async () => {
    const { data } = await embed([
      'which team owns payments',
      'The payments service is owned by the Orion team.',
      'Meals are reimbursed up to 60 USD per day.',
    ]);
    const [query, related, unrelated] = data.map(({ embedding }) => {
      return embedding;
    });
    assert.ok(dot(query, related) > dot(query, unrelated) + 0.1);
  });
});

describe('modelStub — fails closed', () => {
  test('health answers, an unknown path is a 404 naming it', async () => {
    assert.equal((await get('/health')).status, 200);
    await refused(await get('/api/tags'), 404, /\/api\/tags/);
    await refused(await post('/v1/responses', {}), 404, /\/v1\/responses/);
    await refused(
      await get('/v1/chat/completions'),
      404,
      /GET \/v1\/chat\/completions/
    );
  });

  test('a model it does not serve is a 404', async () => {
    await refused(
      await chat({ model: 'gpt-9', messages: [user('hi')] }),
      404,
      /gpt-9/
    );
    await refused(
      await post('/v1/embeddings', { model: CHAT_MODEL, input: 'x' }),
      404,
      /qwen2\.5/
    );
  });

  test('a malformed body is a 400', async () => {
    await refused(await post('/v1/chat/completions', '{'), 400, /JSON/);
    await refused(await chat({ messages: [] }), 400, /messages/);
    await refused(
      await post('/v1/embeddings', { model: EMBEDDING_MODEL, input: [] }),
      400,
      /input/
    );
  });

  test('a field, content part or format it cannot honor is a 501', async () => {
    const messages = [user('hi')];
    await refused(await chat({ messages, n: 2 }), 501, /"n"/);
    await refused(
      await chat({ messages: [user([{ type: 'image_url' }])] }),
      501,
      /image_url/
    );
    await refused(
      await chat({ messages, response_format: { type: 'grammar' } }),
      501,
      /grammar/
    );
    await refused(
      await post('/v1/embeddings', {
        model: EMBEDDING_MODEL,
        input: 'x',
        encoding_format: 'base64',
      }),
      501,
      /base64/
    );
  });

  test('every request is one log line naming the rule taken', async () => {
    logged.length = 0;
    await callsOf({
      messages: [user('Paris')],
      tools: [WEATHER],
      tool_choice: forced('get_weather'),
    });
    await get('/nope');
    assert.equal(logged.length, 2);
    assert.match(
      logged[0],
      /POST \/v1\/chat\/completions .*tool_choice=get_weather .*rule=forced-tool .*get_weather/
    );
    assert.match(logged[1], /GET \/nope .*404/);
  });
});

describe('modelStub — refuses a malformed chat request', () => {
  test('a tool whose parameters are not an object schema is a 400', async () => {
    const messages = [user('hi')];
    const withParameters = (parameters) => {
      return [{ type: 'function', function: { name: 'f', parameters } }];
    };
    for (const parameters of ['{}', [], null, { type: 'string' }]) {
      await refused(
        await chat({ messages, tools: withParameters(parameters) }),
        400,
        /"f".*parameters/
      );
    }
  });

  test('a message role Ollama does not know is a 400 naming it', async () => {
    await refused(
      await chat({ messages: [{ role: 'robot', content: 'hi' }] }),
      400,
      /"robot"/
    );
    await refused(
      await chat({ messages: [user('hi'), { content: 'no role' }] }),
      400,
      /role/
    );
  });
});
