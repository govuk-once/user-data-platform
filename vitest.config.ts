import { defineConfig } from 'vitest/config';
import tsconfigPaths from 'vite-tsconfig-paths';
import path from 'path';

export default defineConfig({
  plugins: [tsconfigPaths()],
  test: {
    globals: true,
    environment: 'node',
    include: ['**/*.test.ts'],
    server: {
      deps: {
        inline: ['@govuk-connect/tag'],
      },
    },
    coverage: {
      enabled: true,
      provider: 'v8',
      reportsDirectory: process.env.VITEST_COVERAGE_DIR ?? './coverage',
      reporter: ['text', 'lcov'],
    },
  },
  resolve: {
    alias: {
      '@libs/data-access': path.resolve(__dirname, './libs/data-access/index.ts'),
      '@libs/utils': path.resolve(__dirname, './libs/utils/index.ts'),
      '@libs/live-schema': path.resolve(__dirname, './libs/live-schema/index.ts'),
    },
  },
});
