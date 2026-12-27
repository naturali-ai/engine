import { PassThrough } from 'node:stream';

import { readPullStream } from '../pullStream';

const IMAGE = 'pgvector/pgvector:0.8.7-pg18-trixie';

const feed = (args: { lines: object[] }) => {
  const stream = new PassThrough();
  setImmediate(() => {
    for (const line of args.lines) {
      stream.write(`${JSON.stringify(line)}\r\n`);
    }
    stream.end();
  });
  return stream;
};

test('a pull stream with an error line fails with the registry message', async () => {
  const stream = feed({
    lines: [
      { status: 'Pulling from pgvector/pgvector', id: '0.8.7-pg18-trixie' },
      {
        errorDetail: { message: 'unexpected EOF' },
        error: 'unexpected EOF',
      },
    ],
  });

  await expect(readPullStream({ stream, image: IMAGE })).rejects.toThrow(
    `Pulling ${IMAGE} failed: unexpected EOF`
  );
});

test('a pull stream without an error line resolves', async () => {
  const stream = feed({
    lines: [
      { status: 'Pulling from pgvector/pgvector', id: '0.8.7-pg18-trixie' },
      { status: `Status: Downloaded newer image for ${IMAGE}` },
    ],
  });

  await expect(
    readPullStream({ stream, image: IMAGE })
  ).resolves.toBeUndefined();
});

test('an error line split across chunks is still read', async () => {
  const stream = new PassThrough();
  const line = `${JSON.stringify({ error: 'toomanyrequests: rate limit' })}\n`;
  setImmediate(() => {
    stream.write(line.slice(0, 10));
    stream.write(line.slice(10));
    stream.end();
  });

  await expect(readPullStream({ stream, image: IMAGE })).rejects.toThrow(
    'toomanyrequests: rate limit'
  );
});
