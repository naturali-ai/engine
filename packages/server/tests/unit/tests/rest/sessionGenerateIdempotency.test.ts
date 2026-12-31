import { db } from 'src/db';
import { sweepPendingReplies } from 'src/lib/conversationTurnRecovery';
import { sweepExpiredGenerations } from 'src/lib/generationSweep';
import {
  startGenerationSweepScheduler,
  stopGenerationSweepScheduler,
} from 'src/lib/generationSweepScheduler';

import {
  createScopedPrincipal,
  setupProjectWithUsers,
} from '../../fixtures/bootstrap';
import {
  type ChatCompletionsStub,
  providerFailure,
  type RecordedRequest,
  startChatCompletionsStub,
  type StubReply,
  textCompletion,
  toolCallCompletion,
} from '../../fixtures/chatCompletionsStub';
import { holdsThroughout, pollUntil } from '../../fixtures/poll';
import { startSecondServerProcess } from '../../fixtures/secondServerProcess';
import { authenticatedTestClient, testClient } from '../../testClient';

/**
 * One key starts at most one turn in a session, whichever process and mode a
 * repeat arrives in. The model is a local server that counts its calls and can
 * hold an answer, so a repeat is made to arrive while the turn runs.
 */

const ANSWER = 'The refund was approved.';

type Frame = { event?: string; data: string };

const framesOf = (text: string): Frame[] => {
  return text.split('\n\n').flatMap((block) => {
    const lines = block.split('\n');
    const field = (name: string) => {
      return lines
        .find((line) => {
          return line.startsWith(`${name}: `);
        })
        ?.slice(name.length + 2);
    };
    const data = field('data');
    return data === undefined ? [] : [{ event: field('event'), data }];
  });
};

/** What a client of the stream reads: the turn, its text and its last row. */
const readStream = (text: string) => {
  const frames = framesOf(text);
  const named = (event: string) => {
    return frames
      .filter((frame) => {
        return frame.event === event;
      })
      .map((frame) => {
        return JSON.parse(frame.data) as Record<string, unknown>;
      });
  };
  return {
    accepted: named('accepted')[0],
    text: frames
      .filter((frame) => {
        return frame.event === undefined && frame.data !== '[DONE]';
      })
      .map((frame) => {
        return JSON.parse(frame.data).choices[0].delta.content as string;
      })
      .join(''),
    lastRow: named('progress').at(-1)?.type,
    end: frames.at(-1)?.data,
  };
};

/** `text` as the chat-completions SSE a streamed request receives. */
const streamedCompletion = (text: string): StubReply => {
  const chunk = (delta: object, finish: string | null) => {
    return `data: ${JSON.stringify({
      id: 'chatcmpl-stub',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'stub-model',
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
  };
  const words = (text.match(/\S+\s*/g) ?? []).map((content) => {
    return chunk({ content }, null);
  });
  return {
    contentType: 'text/event-stream',
    body: Buffer.from(
      `${chunk({ role: 'assistant' }, null)}${words.join('')}${chunk({}, 'stop')}data: [DONE]\n\n`
    ),
  };
};

const answer = (text: string) => {
  return ({ body }: RecordedRequest): StubReply => {
    return body.stream ? streamedCompletion(text) : textCompletion(text);
  };
};

describe('POST /api/v1/sessions/:session_id/generate with an idempotency key', () => {
  let stub: ChatCompletionsStub;
  let token: string;
  let noSendToken: string;
  let projectId: string;
  let providerId: string;
  let agentId: string;
  let keys = 0;

  const newKey = () => {
    keys += 1;
    return `send-${keys}`;
  };

  const api = () => {
    return authenticatedTestClient(token);
  };

  const createAgent = async (body: object = {}): Promise<string> => {
    keys += 1;
    const res = await api()
      .post('/api/v1/agents')
      .send({
        project_id: projectId,
        ai_provider_id: providerId,
        name: `Keyed ${keys}`,
        ...body,
      });
    expect(res.status).toBe(201);
    return res.body.id;
  };

  /** A session whose person has spoken. */
  const openSession = async (
    args: { agent?: string; silent?: boolean; body?: object } = {}
  ): Promise<string> => {
    const session = await api()
      .post('/api/v1/sessions')
      .send({ agent_id: args.agent ?? agentId, ...args.body });
    expect(session.status).toBe(201);
    if (!args.silent) {
      const message = await api()
        .post(`/api/v1/sessions/${session.body.id}/messages`)
        .send({ message: 'Was it approved?' });
      expect(message.status).toBe(201);
    }
    return session.body.id;
  };

  const generate = async (args: {
    session: string;
    key?: string;
    header?: string;
    query?: string;
    body?: object;
    token?: string;
  }) => {
    const request = authenticatedTestClient(args.token ?? token).post(
      `/api/v1/sessions/${args.session}/generate${args.query ?? ''}`
    );
    if (args.header) request.set('Idempotency-Key', args.header);
    return request.send({
      ...(args.key ? { idempotency_key: args.key } : {}),
      ...args.body,
    });
  };

  const waited = (args: Omit<Parameters<typeof generate>[0], 'query'>) => {
    return generate({ ...args, query: '?wait=true' });
  };

  const streamed = (args: Parameters<typeof generate>[0]) => {
    return generate({ ...args, body: { stream: true, ...args.body } });
  };

  /** Holds the model's next answers until `release`. */
  const holdModel = () => {
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    stub.reply(async (request) => {
      await released;
      return answer(ANSWER)(request);
    });
    return { release };
  };

  const untilModelCalled = (count: number) => {
    return pollUntil({
      read: () => {
        return stub.completions.length;
      },
      done: (length) => {
        return length >= count;
      },
    });
  };

  const readGeneration = async (id: string) => {
    const res = await api().get(`/api/v1/generations/${id}`);
    expect(res.status).toBe(200);
    return res.body;
  };

  const untilSettled = (id: string) => {
    return pollUntil({
      read: () => {
        return readGeneration(id);
      },
      done: ({ status }) => {
        return status !== 'running';
      },
    });
  };

  const turnsOf = async (session: string): Promise<string[]> => {
    const res = await api().get(`/api/v1/generations?session_id=${session}`);
    expect(res.status).toBe(200);
    return res.body.data.map((generation: { id: string }) => {
      return generation.id;
    });
  };

  beforeAll(async () => {
    stub = await startChatCompletionsStub();
    const setup = await setupProjectWithUsers({
      prefix: 'sessidem',
      policyActions: ['agents:GetAgent'],
      createNoPermUser: false,
    });
    token = setup.adminToken;
    projectId = setup.projectId;
    noSendToken = await createScopedPrincipal({
      adminToken: token,
      projectId,
      username: 'sessidemread',
      actions: ['agents:GetSession'],
    });
    const provider = await api().post('/api/v1/ai-providers').send({
      project_id: projectId,
      name: 'Counting Provider',
      provider: 'ollama',
      default_model: 'stub-model',
      base_url: stub.baseUrl,
    });
    expect(provider.status).toBe(201);
    providerId = provider.body.id;
    agentId = await createAgent();
  });

  beforeEach(() => {
    stub.completions.length = 0;
    stub.reply(answer(ANSWER));
  });

  afterAll(async () => {
    await stub.close();
  });

  describe('requests in flight together', () => {
    test('two waited ones run one turn, and neither aborts it', async () => {
      const session = await openSession();
      const key = newKey();

      const [a, b] = await Promise.all([
        waited({ session, key }),
        waited({ session, key }),
      ]);

      expect([a.status, b.status]).toEqual([200, 200]);
      expect(a.body.content).toBe(ANSWER);
      expect(b.body.generation_id).toBe(a.body.generation_id);
      expect(b.body.content).toBe(ANSWER);
      expect(b.body.message).toEqual(a.body.message);
      expect(stub.completions).toHaveLength(1);
      expect(await turnsOf(session)).toEqual([a.body.generation_id]);
    });

    test('a repeat of each mode joins a turn the model is still writing', async () => {
      const session = await openSession();
      const key = newKey();
      const model = holdModel();
      const first = streamed({ session, key });
      await untilModelCalled(1);

      const handle = await generate({ session, key });
      const repeats = Promise.all([
        streamed({ session, key }),
        waited({ session, key }),
      ]);
      model.release();
      const [live, [again, blocking]] = await Promise.all([first, repeats]);

      const original = readStream(live.text);
      expect(original).toMatchObject({ text: ANSWER, end: '[DONE]' });
      expect(handle.status).toBe(202);
      expect(handle.body).toEqual(original.accepted);
      expect(readStream(again.text)).toEqual(original);
      expect(blocking.status).toBe(200);
      expect(blocking.body.generation_id).toBe(original.accepted.generation_id);
      expect(stub.completions).toHaveLength(1);
    });

    test('in different processes run one turn', async () => {
      const other = await startSecondServerProcess();
      const elsewhere = async (args: {
        session: string;
        key: string;
        query?: string;
        stream?: boolean;
      }) => {
        const res = await fetch(
          `${other.baseUrl}/api/v1/sessions/${args.session}/generate${args.query ?? ''}`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
              'Idempotency-Key': args.key,
            },
            body: JSON.stringify({ stream: args.stream }),
          }
        );
        return { status: res.status, text: await res.text() };
      };
      try {
        const together = await openSession();
        const key = newKey();
        const [here, there] = await Promise.all([
          waited({ session: together, key }),
          elsewhere({ session: together, key, query: '?wait=true' }),
        ]);
        expect([here.status, there.status]).toEqual([200, 200]);
        expect(JSON.parse(there.text)).toMatchObject({
          generation_id: here.body.generation_id,
          content: ANSWER,
        });
        expect(stub.completions).toHaveLength(1);

        const joined = await openSession();
        const model = holdModel();
        const first = streamed({ session: joined, key });
        await untilModelCalled(2);
        const repeat = elsewhere({ session: joined, key, stream: true });
        model.release();
        const original = readStream((await first).text);
        expect(original).toMatchObject({ text: ANSWER, end: '[DONE]' });
        expect(readStream((await repeat).text)).toEqual(original);
        expect(stub.completions).toHaveLength(2);
        expect(await turnsOf(joined)).toHaveLength(1);
      } finally {
        await other.close();
      }
    });
  });

  describe('a repeat after the turn ended', () => {
    test('answers the same turn in every mode and calls no model', async () => {
      const session = await openSession();
      const key = newKey();
      const first = await waited({ session, key });
      expect(first.status).toBe(200);
      const { model, ...turn } = first.body;
      expect(model).toBe('stub-model');

      const blocking = await waited({ session, key });
      const handle = await generate({ session, key });
      const stream = await streamed({ session, key });

      expect(blocking.status).toBe(200);
      expect(blocking.body).toEqual(turn);
      const accepted = {
        status: 'accepted',
        session_id: session,
        generation_id: turn.generation_id,
        trace_id: turn.trace_id,
      };
      expect(handle.status).toBe(202);
      expect(handle.body).toEqual(accepted);
      expect(stream.status).toBe(200);
      expect(readStream(stream.text)).toEqual({
        accepted,
        text: ANSWER,
        lastRow: 'generations.completed',
        end: '[DONE]',
      });
      expect(stub.completions).toHaveLength(1);
      expect(await turnsOf(session)).toEqual([turn.generation_id]);
    });

    test('of a background turn answers its handle', async () => {
      const session = await openSession();
      const key = newKey();
      const first = await generate({ session, key });
      expect(first.status).toBe(202);
      await untilSettled(first.body.generation_id);

      const repeat = await generate({ session, key });
      const stream = await streamed({ session, key });

      expect(repeat.status).toBe(202);
      expect(repeat.body).toEqual(first.body);
      expect(readStream(stream.text)).toMatchObject({
        accepted: first.body,
        text: ANSWER,
      });
      expect(stub.completions).toHaveLength(1);
    });

    test('answers its reply when later turns moved the conversation on', async () => {
      const session = await openSession();
      const key = newKey();
      const first = await waited({ session, key });
      stub.reply(answer('Something later.'));
      await api()
        .post(`/api/v1/sessions/${session}/messages`)
        .send({ message: 'And now?' });
      expect((await waited({ session, key: newKey() })).status).toBe(200);

      const repeat = await waited({ session, key });

      expect(repeat.body.generation_id).toBe(first.body.generation_id);
      expect(repeat.body.content).toBe(ANSWER);
    });

    test('that failed answers the failure and runs nothing', async () => {
      const session = await openSession();
      const key = newKey();
      stub.reply(providerFailure(400));
      const first = await waited({ session, key });
      expect(first.status).toBe(502);
      const calls = stub.completions.length;
      stub.reply(answer(ANSWER));

      const blocking = await waited({ session, key });
      const stream = await streamed({ session, key });

      expect(blocking.status).toBe(502);
      expect(blocking.body.error.code).toBe(first.body.error.code);
      expect(blocking.body.error.meta.generation_id).toBe(
        first.body.error.meta.generation_id
      );
      expect(readStream(stream.text)).toMatchObject({
        text: '',
        lastRow: 'generations.failed',
        end: '[DONE]',
      });
      expect(stub.completions).toHaveLength(calls);
      expect(await turnsOf(session)).toHaveLength(1);
    });

    test('that failed leaves no reply pending', async () => {
      const session = await openSession();
      stub.reply(providerFailure(400));
      const failed = await waited({ session, key: newKey() });
      stub.reply(answer(ANSWER));
      const interrupted = await waited({ session, key: newKey() });
      await db.Generation.update(
        {
          status: 'running',
          replyPending: true,
          leaseExpiresAt: new Date(Date.now() - 1000),
        },
        { where: { publicId: interrupted.body.generation_id } }
      );
      await sweepExpiredGenerations();

      const generations = await db.Generation.findAll({
        where: {
          publicId: [
            failed.body.error.meta.generation_id,
            interrupted.body.generation_id,
          ],
        },
      });
      expect(
        generations.map((generation) => {
          return [generation.status, generation.replyPending];
        })
      ).toEqual([
        ['failed', false],
        ['failed', false],
      ]);
    });

    test('of an agent whose steps are never stored still answers its text', async () => {
      const agent = await createAgent({ trace_content_mode: 'none' });
      const session = await openSession({ agent });
      const key = newKey();
      const first = await streamed({ session, key });
      expect(readStream(first.text).text).toBe(ANSWER);

      const repeat = await streamed({ session, key });

      expect(readStream(repeat.text)).toEqual(readStream(first.text));
      expect(stub.completions).toHaveLength(1);
    });

    test('whose reply was deleted is 409 GENERATION_CONTENT_UNAVAILABLE', async () => {
      const session = await openSession();
      const key = newKey();
      const first = await waited({ session, key });
      const read = await api().get(`/api/v1/sessions/${session}`);
      const deleted = await api().delete(
        `/api/v1/conversations/${read.body.conversation_id}/messages/${first.body.message.document_id}`
      );
      expect(deleted.status).toBe(204);
      await db.Generation.update(
        { completedAt: new Date(Date.now() - 60_000) },
        { where: { publicId: first.body.generation_id } }
      );

      const repeat = await waited({ session, key });

      expect(repeat.status).toBe(409);
      expect(repeat.body.error.code).toBe('GENERATION_CONTENT_UNAVAILABLE');
      expect(stub.completions).toHaveLength(1);
    });

    test('whose reply is still being stored waits for it', async () => {
      const session = await openSession();
      const key = newKey();
      const first = await waited({ session, key });
      const generationId = first.body.generation_id;
      const [hidden] = await db.ConversationMessage.update(
        { generationPublicId: null },
        { where: { generationPublicId: generationId } }
      );
      expect(hidden).toBe(1);

      const repeat = waited({ session, key });
      setTimeout(() => {
        void db.ConversationMessage.update(
          { generationPublicId: generationId },
          { where: { role: 'assistant', generationPublicId: null } }
        );
      }, 400);

      expect((await repeat).body.generation_id).toBe(generationId);
    });

    describe('whose process died after settling and before storing the reply', () => {
      /** What a process that died there leaves: the turn completed, no reply. */
      const loseReply = async (generationId: string) => {
        const lost = await db.ConversationMessage.destroy({
          where: { generationPublicId: generationId },
        });
        expect(lost).toBe(1);
        await db.Generation.update(
          {
            replyPending: true,
            replyStored: false,
            completedAt: new Date(Date.now() - 60_000),
          },
          { where: { publicId: generationId } }
        );
      };

      const repliesTo = async (session: string, generationId: string) => {
        const read = await api().get(`/api/v1/sessions/${session}`);
        const messages = await api().get(
          `/api/v1/conversations/${read.body.conversation_id}/messages`
        );
        expect(messages.status).toBe(200);
        const replies = await db.ConversationMessage.count({
          where: { generationPublicId: generationId },
        });
        return { messages: messages.body.data, replies };
      };

      test('stores the reply once and answers it', async () => {
        const session = await openSession();
        const key = newKey();
        const first = await waited({ session, key });
        const generationId = first.body.generation_id;
        await loseReply(generationId);

        const repeat = await waited({ session, key });
        const again = await waited({ session, key });

        expect(repeat.status).toBe(200);
        expect(repeat.body).toMatchObject({
          generation_id: generationId,
          content: ANSWER,
        });
        expect(again.body.content).toBe(ANSWER);
        const { messages, replies } = await repliesTo(session, generationId);
        expect(replies).toBe(1);
        expect(messages.at(-1)).toMatchObject({
          role: 'assistant',
          content: ANSWER,
        });
        expect(stub.completions).toHaveLength(1);
      });

      test('stores it once for repeats in flight together', async () => {
        const session = await openSession();
        const key = newKey();
        const first = await waited({ session, key });
        const generationId = first.body.generation_id;
        await loseReply(generationId);

        const repeats = await Promise.all([
          waited({ session, key }),
          waited({ session, key }),
          streamed({ session, key }),
        ]);

        expect(repeats[0].body.content).toBe(ANSWER);
        expect(repeats[1].body.content).toBe(ANSWER);
        expect(readStream(repeats[2].text).text).toBe(ANSWER);
        expect((await repliesTo(session, generationId)).replies).toBe(1);
      });

      test('the sweep stores the reply once with no repeat', async () => {
        const session = await openSession();
        const first = await waited({ session, key: newKey() });
        const generationId = first.body.generation_id;
        await loseReply(generationId);

        startGenerationSweepScheduler();
        try {
          await pollUntil({
            read: () => {
              return db.Generation.findOne({
                where: { publicId: generationId },
              });
            },
            done: (generation) => {
              return generation?.replyPending === false;
            },
          });
        } finally {
          stopGenerationSweepScheduler();
        }
        await sweepPendingReplies();

        const { messages, replies } = await repliesTo(session, generationId);
        expect(replies).toBe(1);
        expect(messages.at(-1)).toMatchObject({
          role: 'assistant',
          content: ANSWER,
        });
        const generation = await db.Generation.findOne({
          where: { publicId: generationId },
        });
        expect(generation?.replyPending).toBe(false);
        expect(stub.completions).toHaveLength(1);
      });

      test('the sweep leaves a turn within its grace to its own process', async () => {
        const session = await openSession();
        const first = await waited({ session, key: newKey() });
        const generationId = first.body.generation_id;
        await loseReply(generationId);
        await db.Generation.update(
          { completedAt: new Date() },
          { where: { publicId: generationId } }
        );

        await sweepPendingReplies();

        expect((await repliesTo(session, generationId)).replies).toBe(0);
      });

      test('the sweep stops on a turn whose content was not kept', async () => {
        const agent = await createAgent({ trace_content_mode: 'none' });
        const session = await openSession({ agent });
        const first = await waited({ session, key: newKey() });
        const generationId = first.body.generation_id;
        await loseReply(generationId);

        await sweepPendingReplies();

        const generation = await db.Generation.findOne({
          where: { publicId: generationId },
        });
        expect(generation?.replyPending).toBe(false);
        expect((await repliesTo(session, generationId)).replies).toBe(0);
      });

      test('the sweep never brings back a deleted reply', async () => {
        const session = await openSession();
        const first = await waited({ session, key: newKey() });
        const read = await api().get(`/api/v1/sessions/${session}`);
        const deleted = await api().delete(
          `/api/v1/conversations/${read.body.conversation_id}/messages/${first.body.message.document_id}`
        );
        expect(deleted.status).toBe(204);
        await db.Generation.update(
          { completedAt: new Date(Date.now() - 60_000) },
          { where: { publicId: first.body.generation_id } }
        );

        await sweepPendingReplies();

        expect(
          (await repliesTo(session, first.body.generation_id)).replies
        ).toBe(0);
      });
    });

    test('with an empty answer streams its end and no text', async () => {
      const session = await openSession();
      const key = newKey();
      stub.reply(answer(''));
      const first = await waited({ session, key });
      expect(first.status).toBe(200);

      const repeat = await streamed({ session, key });

      expect(readStream(repeat.text)).toMatchObject({
        text: '',
        lastRow: 'generations.completed',
        end: '[DONE]',
      });
    });

    test.each([
      [
        'a code of another service',
        { code: 'THEIR_OWN_CODE', message: 'Not today.', meta: { shelf: 3 } },
        { message: 'Not today.', meta: { shelf: 3 } },
      ],
      ['no error', null, { message: 'Generation failed.' }],
    ])(
      'that failed with %s is a GENERATION_FAILED',
      async (_name, error, answered) => {
        const session = await openSession();
        const key = newKey();
        const first = await waited({ session, key });
        await db.Generation.update(
          { status: 'failed', error },
          { where: { publicId: first.body.generation_id } }
        );

        const repeat = await waited({ session, key });

        expect(repeat.body.error).toMatchObject({
          code: 'GENERATION_FAILED',
          ...answered,
        });
        expect(repeat.body.error.meta.generation_id).toBe(
          first.body.generation_id
        );
      }
    );

    test('whose text left the storage is 409, and ends a stream', async () => {
      const session = await openSession();
      const key = newKey();
      const first = await waited({ session, key });
      const document = await db.Document.findOne({
        where: { publicId: first.body.message.document_id },
        rejectOnEmpty: true,
      });
      await db.File.update(
        { storagePath: '/nowhere/reply.txt' },
        { where: { id: document.fileId } }
      );

      const repeat = await waited({ session, key });
      const stream = await streamed({ session, key });

      expect(repeat.status).toBe(409);
      expect(repeat.body.error.code).toBe('GENERATION_CONTENT_UNAVAILABLE');
      expect(stream.text).toContain('GENERATION_CONTENT_UNAVAILABLE');
      expect(stub.completions).toHaveLength(1);
    });

    test('paused and resumed under a waiting repeat is answered as it ends', async () => {
      const session = await openSession();
      const key = newKey();
      const first = await waited({ session, key });
      const where = { publicId: first.body.generation_id };
      const { id } = await db.Generation.findOne({
        where,
        rejectOnEmpty: true,
      });
      const append = async (type: string) => {
        const last = Number(
          await db.GenerationProgressEvent.max('seq', {
            where: { generationId: id },
          })
        );
        await db.GenerationProgressEvent.create({
          generationId: id,
          seq: last + 1,
          type,
        });
      };
      await db.Generation.update({ status: 'running' }, { where });
      await db.GenerationProgressEvent.destroy({
        where: { generationId: id, type: 'generations.completed' },
      });

      let answered = false;
      const repeat = waited({ session, key }).finally(() => {
        answered = true;
      });
      // Resumed before the repeat reads the pause: the row is there, the status is not.
      await append('generations.requires_action');
      await holdsThroughout({
        read: () => {
          return answered;
        },
        check: (settled) => {
          expect(settled).toBe(false);
        },
      });
      await db.Generation.update({ status: 'completed' }, { where });
      await append('generations.completed');

      expect((await repeat).body.content).toBe(ANSWER);
      expect(stub.completions).toHaveLength(1);
    });

    test('is answered on a closed session', async () => {
      const session = await openSession();
      const key = newKey();
      const first = await waited({ session, key });
      const closed = await api()
        .patch(`/api/v1/sessions/${session}`)
        .send({ status: 'closed' });
      expect(closed.status).toBe(200);

      const repeat = await waited({ session, key });
      const fresh = await waited({ session, key: newKey() });

      expect(repeat.status).toBe(200);
      expect(repeat.body.generation_id).toBe(first.body.generation_id);
      expect(fresh.status).toBe(409);
      expect(fresh.body.error.code).toBe('SESSION_CLOSED');
    });

    test('is answered on an expired session', async () => {
      const session = await openSession({
        body: { inactivity_ttl_seconds: 60 },
      });
      const key = newKey();
      const first = await waited({ session, key });
      await db.Session.update(
        { lastActivityAt: new Date(Date.now() - 120_000) },
        { where: { publicId: session } }
      );

      const repeat = await waited({ session, key });
      const fresh = await waited({ session, key: newKey() });

      expect(repeat.status).toBe(200);
      expect(repeat.body.generation_id).toBe(first.body.generation_id);
      expect(fresh.status).toBe(410);
    });
  });

  test('a turn paused on a client tool is answered as it stands, then as it ends', async () => {
    const tool = await api()
      .post('/api/v1/tools')
      .send({
        project_id: projectId,
        name: 'ask_person',
        type: 'client',
        parameters: { type: 'object', properties: {} },
      });
    expect(tool.status).toBe(201);
    const agent = await createAgent({
      tool_bindings: [{ tool_id: tool.body.id }],
    });
    const session = await openSession({ agent });
    const key = newKey();
    stub.reply(toolCallCompletion([{ id: 'call_1', name: 'ask_person' }]));
    const paused = await waited({ session, key });
    expect(paused.status).toBe(200);
    expect(paused.body.status).toBe('requires_action');

    const repeat = await waited({ session, key });
    const stream = await streamed({ session, key });

    expect(repeat.body).toEqual(paused.body);
    expect(readStream(stream.text)).toMatchObject({
      text: '',
      lastRow: 'generations.requires_action',
      end: '[DONE]',
    });
    expect(stub.completions).toHaveLength(1);

    const { pendingState } = await db.Generation.findOne({
      where: { publicId: paused.body.generation_id },
      rejectOnEmpty: true,
    });
    const setPendingState = (state: typeof pendingState) => {
      return db.Generation.update(
        { pendingState: state },
        { where: { publicId: paused.body.generation_id } }
      );
    };
    await setPendingState(null);
    const erased = await waited({ session, key });
    expect(erased.status).toBe(409);
    expect(erased.body.error.code).toBe('GENERATION_CONTENT_UNAVAILABLE');
    await setPendingState(pendingState);

    stub.reply(answer(ANSWER));
    const resumed = await api()
      .post(`/api/v1/sessions/${session}/tool-outputs`)
      .send({
        generation_id: paused.body.generation_id,
        tool_outputs: [{ tool_call_id: 'call_1', output: 'yes' }],
      });
    expect(resumed.body.status).toBe('completed');

    const ended = await waited({ session, key });
    const endedStream = await streamed({ session, key });

    expect(ended.body.content).toBe(ANSWER);
    expect(ended.body.generation_id).toBe(paused.body.generation_id);
    expect(readStream(endedStream.text)).toMatchObject({
      text: ANSWER,
      lastRow: 'generations.completed',
      end: '[DONE]',
    });
    expect(stub.completions).toHaveLength(2);
  });

  describe('a first attempt that recorded no turn', () => {
    test('refused, leaves the key free', async () => {
      const session = await openSession({ silent: true });
      const key = newKey();
      const refused = await waited({ session, key });
      expect(refused.status).toBe(400);
      expect(refused.body.error.code).toBe('NO_MESSAGE_TO_ANSWER');
      await api()
        .post(`/api/v1/sessions/${session}/messages`)
        .send({ message: 'Now there is one.' });

      const repeat = await waited({ session, key });

      expect(repeat.status).toBe(200);
      expect(repeat.body.content).toBe(ANSWER);
    });

    test('in a process that died, is taken over', async () => {
      const session = await openSession();
      const key = newKey();
      await db.Session.update(
        {
          generatingAt: new Date(Date.now() - 61_000),
          generatingIdempotencyKey: key,
        },
        { where: { publicId: session } }
      );

      const other = await waited({ session, key: newKey() });
      const repeat = await waited({ session, key });

      expect(other.status).toBe(409);
      expect(other.body.error.code).toBe('GENERATION_ALREADY_IN_PROGRESS');
      expect(repeat.status).toBe(200);
      expect(stub.completions).toHaveLength(1);
    });

    test('in another process, is waited for', async () => {
      const session = await openSession();
      const key = newKey();
      await db.Session.update(
        { generatingAt: new Date(), generatingIdempotencyKey: key },
        { where: { publicId: session } }
      );

      const repeat = waited({ session, key });
      // The other attempt is refused, and frees the session.
      setTimeout(() => {
        void db.Session.update(
          { generatingAt: null },
          { where: { publicId: session } }
        );
      }, 400);

      expect((await repeat).status).toBe(200);
      expect(stub.completions).toHaveLength(1);
    });
  });

  test('a turn whose process died answers its interruption', async () => {
    const session = await openSession();
    const key = newKey();
    const first = await waited({ session, key });
    await db.Generation.update(
      { status: 'running', leaseExpiresAt: new Date(Date.now() - 1000) },
      { where: { publicId: first.body.generation_id } }
    );
    await db.GenerationProgressEvent.destroy({
      where: { type: 'generations.completed' },
    });

    const repeat = waited({ session, key });
    setTimeout(() => {
      void sweepExpiredGenerations();
    }, 200);

    const res = await repeat;
    expect(res.body.error.code).toBe('GENERATION_INTERRUPTED');
    expect(res.body.error.meta.generation_id).toBe(first.body.generation_id);
    expect(stub.completions).toHaveLength(1);
  });

  describe('another request', () => {
    test('under another key cancels the turn in flight and runs its own', async () => {
      const session = await openSession();
      const model = holdModel();
      const key = newKey();
      const first = waited({ session, key });
      await untilModelCalled(1);
      stub.reply(answer(ANSWER));

      const second = await waited({ session, key: newKey() });
      model.release();
      const cancelled = await first;

      expect(second.status).toBe(200);
      expect(cancelled.body.error.code).toBe('GENERATION_ABORTED');
      const repeat = await waited({ session, key });
      expect(repeat.body.error.code).toBe('GENERATION_ABORTED');
      expect(stub.completions).toHaveLength(2);
    });

    test('without a key runs again each time', async () => {
      const session = await openSession();

      const first = await waited({ session });
      const second = await waited({ session });

      expect(second.status).toBe(200);
      expect(second.body.generation_id).not.toBe(first.body.generation_id);
      expect(stub.completions).toHaveLength(2);
    });

    test('under the same key in another session, or on the agent, is its own', async () => {
      const key = newKey();
      const first = await waited({ session: await openSession(), key });

      const sibling = await waited({ session: await openSession(), key });
      const bare = await api()
        .post(`/api/v1/agents/${agentId}/generate?wait=true`)
        .send({
          messages: [{ role: 'user', content: 'Hi' }],
          idempotency_key: key,
        });

      expect(sibling.status).toBe(200);
      expect(sibling.body.generation_id).not.toBe(first.body.generation_id);
      expect(bare.status).toBe(200);
      expect(stub.completions).toHaveLength(3);
    });

    test.each([
      ['model', { model: 'another-model' }],
      ['tool_context', { tool_context: { channel: 'b' } }],
      ['connection_notice', { connection_notice: false }],
    ])('with a different %s under the key is 409', async (_field, body) => {
      const session = await openSession();
      const key = newKey();
      expect((await waited({ session, key })).status).toBe(200);

      const waitedReuse = await waited({ session, key, body });
      const streamedReuse = await streamed({ session, key, body });

      for (const reused of [waitedReuse, streamedReuse]) {
        expect(reused.status).toBe(409);
        expect(reused.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
        expect(reused.body.error.meta).toEqual({ idempotency_key: key });
      }
      expect(stub.completions).toHaveLength(1);
    });
  });

  describe('the key itself', () => {
    test('is one in the header and in the body, and reads back on the generation', async () => {
      const session = await openSession();
      const key = newKey();
      const first = await waited({ session, header: key });

      const repeat = await waited({ session, key });

      expect(repeat.body.generation_id).toBe(first.body.generation_id);
      const record = await readGeneration(first.body.generation_id);
      expect(record.idempotency_key).toBe(key);
    });

    test('differing between header and body is 400', async () => {
      const session = await openSession();

      const res = await waited({ session, header: newKey(), key: newKey() });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('does not answer a caller who may not generate in the session', async () => {
      const session = await openSession();
      const key = newKey();
      await waited({ session, key });

      const anonymous = await testClient
        .post(`/api/v1/sessions/${session}/generate?wait=true`)
        .send({ idempotency_key: key });
      const reader = await waited({ session, key, token: noSendToken });

      expect(anonymous.status).toBe(401);
      expect(reader.status).toBe(403);
    });
  });
});
