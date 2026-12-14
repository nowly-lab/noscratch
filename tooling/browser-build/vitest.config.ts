import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: import.meta.dirname,
  test: {
    include: ['../../packages/{browser-shared,plugin-sdk}/src/**/*.test.ts', '../plugin-tools/src/**/*.test.ts'],
    globals: false,
    testTimeout: 30_000,
  },
});
