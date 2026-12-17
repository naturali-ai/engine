import { deliverSignInCode } from 'src/lib/actorSignInCodeDelivery';

const delivery = { url: 'https://mail.example.org/codes', secret: 's3cret' };
const letter = {
  email: 'ada@example.org',
  code: '123456',
  purpose: 'sign_in' as const,
  projectPublicId: 'proj_abc',
  expiresAt: new Date('2026-01-01T00:00:00Z'),
};

const fetchMock = jest.spyOn(globalThis, 'fetch');

afterEach(() => {
  fetchMock.mockReset();
});

afterAll(() => {
  fetchMock.mockRestore();
});

describe('deliverSignInCode', () => {
  test('answers null when the URL accepts a response without a body', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    await expect(deliverSignInCode({ delivery, letter })).resolves.toBeNull();
  });

  test('records the HTTP status of a refusal', async () => {
    fetchMock.mockResolvedValue(new Response('no', { status: 500 }));
    await expect(deliverSignInCode({ delivery, letter })).resolves.toEqual({
      code: 'ACTOR_SIGN_IN_CODE_DELIVERY_FAILED',
      message:
        'The sign-in code could not be handed to the delivery URL: HTTP 500',
    });
  });

  test('records a timeout without the code', async () => {
    fetchMock.mockRejectedValue(
      Object.assign(new Error('aborted'), { name: 'TimeoutError' })
    );
    const failure = await deliverSignInCode({ delivery, letter });
    expect(failure?.message).toContain('request timed out after 10000ms');
    expect(JSON.stringify(failure)).not.toContain(letter.code);
  });

  test('records an unreachable URL without its cause', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    const failure = await deliverSignInCode({ delivery, letter });
    expect(failure?.message).toBe(
      'The sign-in code could not be handed to the delivery URL: request failed'
    );
  });
});
