// A running model stub and the requests its tests make to it.
import assert from 'node:assert/strict';
import { after, before } from 'node:test';

import { createModelStub } from '../mocks/modelStub.mjs';

export const CHAT_MODEL = 'qwen2.5:0.5b';
export const EMBEDDING_MODEL = 'qwen3-embedding:0.6b';

/** Every line the stub logged. */
export const logged = [];
let stub;
let baseUrl;

/** Starts the stub for the test file that calls it. */
export const startModelStub = () => {
  before(async () => {
    stub = createModelStub({
      log: (line) => {
        logged.push(line);
      },
    });
    await new Promise((resolve) => {
      stub.listen(0, '127.0.0.1', resolve);
    });
    baseUrl = `http://127.0.0.1:${stub.address().port}`;
  });

  after(async () => {
    await new Promise((resolve) => {
      stub.close(resolve);
    });
  });
};

export const get = (path) => {
  return fetch(`${baseUrl}${path}`);
};

export const post = (path, body) => {
  return fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
};

export const chat = (body) => {
  return post('/v1/chat/completions', { model: CHAT_MODEL, ...body });
};

export const user = (content) => {
  return { role: 'user', content };
};

/** The one choice of a completion that must succeed. */
export const choiceOf = async (body) => {
  const res = await chat(body);
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  return json.choices[0];
};

export const textOf = async (body) => {
  const choice = await choiceOf(body);
  assert.equal(choice.finish_reason, 'stop');
  return choice.message.content;
};

/** The calls of a completion, as `[name, arguments]` pairs. */
export const callsOf = async (body) => {
  const choice = await choiceOf(body);
  return (choice.message.tool_calls ?? []).map((call) => {
    return [call.function.name, JSON.parse(call.function.arguments)];
  });
};

export const tool = (args) => {
  const { name, properties = {}, required = [] } = args;
  return {
    type: 'function',
    function: { name, parameters: { type: 'object', properties, required } },
  };
};

export const forced = (name) => {
  return { type: 'function', function: { name } };
};
