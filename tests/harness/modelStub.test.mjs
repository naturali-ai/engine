// When tests/mocks/modelStub.mjs calls a tool, and with which arguments.
//
// Run: pnpm run test:harness
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  callsOf,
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
const LIST_AGENTS = tool({ name: 'lister_list-agents' });
const SEARCH = tool({
  name: 'manuals_search-knowledge',
  properties: { query: { type: 'string' } },
  required: ['query'],
});
const WRITE_MEMORY = tool({
  name: 'write_memory',
  properties: { content: { type: 'string' } },
  required: ['content'],
});
const UPDATE_DOCUMENT = tool({
  name: 'docs_update-document',
  properties: { content: { type: 'string' }, title: { type: 'string' } },
});

const TOOL_TURN = [
  user('List all agents. Use the list-agents tool exactly once.'),
  {
    role: 'assistant',
    content: null,
    tool_calls: [
      {
        id: 'call_1',
        type: 'function',
        function: { name: 'lister_list-agents', arguments: '{}' },
      },
    ],
  },
  { role: 'tool', tool_call_id: 'call_1', content: '[{"name":"alpha"}]' },
];

describe('modelStub — tool_choice', () => {
  test('a named tool is called, with arguments read from the prompt', async () => {
    assert.deepEqual(
      await callsOf({
        messages: [user('Call get_weather with cityName Paris.')],
        tools: [LIST_AGENTS, WEATHER],
        tool_choice: forced('get_weather'),
      }),
      [['get_weather', { cityName: 'Paris' }]]
    );
  });

  test('a named tool the request does not offer is a 400', async () => {
    const res = await chat({
      messages: [user('hi')],
      tools: [LIST_AGENTS],
      tool_choice: forced('get_weather'),
    });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error.message, /get_weather/);
  });

  test('"required" calls the tool the prompt names, else the first', async () => {
    const calls = (content) => {
      return callsOf({
        messages: [user(content)],
        tools: [LIST_AGENTS, WEATHER],
        tool_choice: 'required',
      });
    };
    assert.equal((await calls('Use get_weather now.'))[0][0], 'get_weather');
    assert.equal((await calls('fetch it'))[0][0], 'lister_list-agents');
  });

  test('"required" without tools is a 400', async () => {
    const res = await chat({ messages: [user('x')], tool_choice: 'required' });
    assert.equal(res.status, 400);
  });

  test('"none" answers in text even when the prompt names a tool', async () => {
    const choice = await choiceOf({
      messages: [user('Use the list-agents tool.')],
      tools: [LIST_AGENTS],
      tool_choice: 'none',
    });
    assert.equal(choice.finish_reason, 'stop');
    assert.equal(choice.message.tool_calls, undefined);
  });
});

describe('modelStub — volunteered calls', () => {
  const auto = (body) => {
    return callsOf({ tool_choice: 'auto', ...body });
  };

  test('a tool or action named by the user is called once', async () => {
    assert.deepEqual(
      await auto({ messages: TOOL_TURN.slice(0, 1), tools: [LIST_AGENTS] }),
      [['lister_list-agents', {}]]
    );
    const answer = await textOf({ messages: TOOL_TURN, tools: [LIST_AGENTS] });
    assert.match(answer, /\[\{"name":"alpha"\}\]/);
  });

  test('a new user turn after a tool result may call again', async () => {
    const calls = await auto({
      messages: [...TOOL_TURN, user('Use the list-agents tool again.')],
      tools: [LIST_AGENTS],
    });
    assert.equal(calls.length, 1);
  });

  test('the verb of an action selects it, and a named clause is its argument', async () => {
    assert.deepEqual(
      await auto({
        messages: [
          { role: 'system', content: 'Use your tools to update documents.' },
          user(
            'Please update the note with the content: Updated by the agent.'
          ),
        ],
        tools: [LIST_AGENTS, UPDATE_DOCUMENT],
      }),
      [['docs_update-document', { content: 'Updated by the agent.' }]]
    );
  });

  test('a tool the instructions name is called with the prompt as free text', async () => {
    const question = 'How many devices can the R200 router support?';
    assert.deepEqual(
      await auto({
        messages: [
          {
            role: 'system',
            content: 'Always call the manuals_search-knowledge tool first.',
          },
          user(question),
        ],
        tools: [SEARCH],
      }),
      [['manuals_search-knowledge', { query: question }]]
    );
  });

  test('a question never triggers a writing tool the instructions name', async () => {
    const turn = (content) => {
      return {
        messages: [
          { role: 'system', content: 'Persist facts with write_memory.' },
          user(content),
        ],
        tools: [WRITE_MEMORY],
      };
    };
    assert.deepEqual(await auto(turn('How do we reach Alice?')), []);
    assert.deepEqual(await auto(turn('Alice moved to Lisbon.')), [
      ['write_memory', { content: 'Alice moved to Lisbon.' }],
    ]);
  });
});

describe('modelStub — how many calls', () => {
  const auto = (body) => {
    return callsOf({ tool_choice: 'auto', ...body });
  };

  test('two named tools are parallel calls unless the request forbids it', async () => {
    const body = {
      messages: [user('Use get_weather and list-agents.')],
      tools: [LIST_AGENTS, WEATHER],
    };
    assert.equal((await auto(body)).length, 2);
    assert.equal(
      (await auto({ ...body, parallel_tool_calls: false })).length,
      1
    );
  });

  test('an unrelated prompt calls nothing', async () => {
    assert.deepEqual(
      await auto({ messages: [user('Say hello')], tools: [WEATHER] }),
      []
    );
  });
});
