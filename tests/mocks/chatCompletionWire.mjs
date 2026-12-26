// The OpenAI-compatible HTTP framing shared by the model mocks.

export const readBody = (req) => {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => {
      chunks.push(chunk);
    });
    req.on('end', () => {
      resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
};

export const sendJson = (res, status, payload) => {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
};

/** Text as word-sized deltas, so a reader of the stream sees more than one. */
const textDeltas = (content) => {
  return (content.match(/\S*\s*/g) ?? []).filter(Boolean).map((piece) => {
    return { content: piece };
  });
};

const messageDeltas = (message) => {
  if (!message.tool_calls) {
    return textDeltas(message.content);
  }
  return message.tool_calls.map((call, index) => {
    return { tool_calls: [{ index, ...call }] };
  });
};

const streamCompletion = (args) => {
  const { res, envelope, message, finishReason, usage, includeUsage } = args;
  const send = (payload) => {
    res.write(
      `data: ${JSON.stringify({ ...envelope, object: 'chat.completion.chunk', ...payload })}\n\n`
    );
  };
  const chunk = (delta, finish = null) => {
    send({ choices: [{ index: 0, delta, finish_reason: finish }] });
  };

  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  chunk({ role: 'assistant' });
  for (const delta of messageDeltas(message)) {
    chunk(delta);
  }
  chunk({}, finishReason);
  if (includeUsage) {
    send({ choices: [], usage });
  }
  res.write('data: [DONE]\n\n');
  res.end();
};

/**
 * Answers a chat completion with `message` (`content`, or `tool_calls`), as
 * JSON or, when the request asks for it, as a stream.
 */
export const sendChatCompletion = (args) => {
  const { res, body, message, finishReason, usage } = args;
  const envelope = {
    id: `chatcmpl-${Math.random().toString(36).slice(2, 12)}`,
    created: Math.floor(Date.now() / 1000),
    model: body.model,
  };

  if (body.stream) {
    streamCompletion({
      res,
      envelope,
      message,
      finishReason,
      usage,
      includeUsage: body.stream_options?.include_usage === true,
    });
    return;
  }

  sendJson(res, 200, {
    ...envelope,
    object: 'chat.completion',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: null, ...message },
        finish_reason: finishReason,
      },
    ],
    usage,
  });
};
