import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: { index: 'src/index.ts', audit: 'cli/main.ts' },
  format: ['esm'],
  dts: true,
  clean: true,
  target: 'es2024',
});
