import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/unit/**/*.test.ts'],
    environment: 'node',
    coverage: {
      provider: 'v8',
      include: ['server/src/**/*.ts'],
      // The worker only calls extract.ts, from a thread whose coverage is not collected.
      exclude: ['server/src/index.ts', 'server/src/lib/extract-worker.ts'],
      reporter: ['text', 'lcov', 'json-summary'],
      thresholds: { lines: 100, functions: 100, branches: 100, statements: 100 },
    },
  },
});
