import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { include: ['src/**/*.test.ts', 'legacy-gateway/**/*.test.ts'], maxWorkers: 1 },
});
