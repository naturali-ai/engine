import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { getContainerRuntimeClient, ImageName } from 'testcontainers';
import { getAuthConfig } from 'testcontainers/build/container-runtime';

import { readPullStream } from './pullStream';

/** The database image every package's tests run on; CI names its mirrored copy. */
export const TEST_POSTGRES_IMAGE =
  process.env.PGVECTOR_IMAGE || 'pgvector/pgvector:0.8.7-pg18-trixie';

const pullTestImage = async (args: { image: string }) => {
  const client = await getContainerRuntimeClient();
  const imageName = ImageName.fromString(args.image);

  if (await client.image.exists(imageName)) {
    return;
  }

  const authconfig = await getAuthConfig(
    imageName.registry ?? client.info.containerRuntime.indexServerAddress
  );
  const stream = await client.container.dockerode.pull(args.image, {
    authconfig,
  });
  await readPullStream({ stream, image: args.image });
};

/**
 * Pulls the image itself first, so a failed pull names its cause; the
 * container start then finds the image present and pulls nothing.
 */
export const startTestPostgres = async () => {
  await pullTestImage({ image: TEST_POSTGRES_IMAGE });
  return new PostgreSqlContainer(TEST_POSTGRES_IMAGE).start();
};
