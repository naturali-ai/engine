import { defineConfig } from '@hey-api/openapi-ts';

export default defineConfig({
  input: './merged-spec.json',
  output: {
    path: 'src/generated',
  },
  parser: {
    transforms: {
      // One type per schema with every property it declares: the read/write
      // split drops untyped objects (`tests/harness/sdkSchemaProperties.test.mjs`).
      readWrite: false,
    },
  },
  plugins: [
    '@hey-api/typescript',
    {
      name: '@hey-api/sdk',
      operations: {
        strategy: 'byTags',
      },
    },
    {
      name: '@hey-api/transformers',
      dates: true,
    },
  ],
});
