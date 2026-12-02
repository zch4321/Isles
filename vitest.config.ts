import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['apps/**/test/**/*.test.ts', 'packages/**/test/**/*.test.ts'],
    // Native fixture processes run in parallel; give polled conditions room under load.
    expect: { poll: { timeout: 5_000 } },
    setupFiles: ['./vitest.setup.ts'],
  },
});
