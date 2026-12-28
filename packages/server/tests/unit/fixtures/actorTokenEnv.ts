import crypto from 'node:crypto';

export const ACTOR_TOKEN_TEST_AUDIENCE = 'https://api.example.com';

const VARIABLES = [
  'ACTOR_TOKEN_AUDIENCE',
  'TOOL_ASSERTION_PRIVATE_KEY',
] as const;

/** Runs `run` in a deployment that mints and accepts actor tokens. */
export const withActorTokens = async (
  run: () => Promise<void>
): Promise<void> => {
  const saved = VARIABLES.map((name) => {
    return [name, process.env[name]] as const;
  });
  process.env.ACTOR_TOKEN_AUDIENCE = ACTOR_TOKEN_TEST_AUDIENCE;
  process.env.TOOL_ASSERTION_PRIVATE_KEY = crypto
    .generateKeyPairSync('ed25519')
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString();
  try {
    await run();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
};
