import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // `plugins/` and `db/` live outside `src/` (apps/api/CLAUDE.md), so they are listed
    // explicitly or its tests never run. Naming a path on the CLI bypasses
    // `include`, so a missing entry only shows up on a full run.
    include: [
      'src/**/__tests__/**/*.test.ts',
      'plugins/**/__tests__/**/*.test.ts',
      'db/**/__tests__/**/*.test.ts',
      'scripts/**/__tests__/**/*.test.mjs',
    ],
    exclude: [
      'src/**/__tests__/**/*.integration.test.ts',
      'plugins/**/__tests__/**/*.integration.test.ts',
    ],
    environment: 'node',
    globals: false,
    // vitest.unit.setup.ts refuses any network connection (#1233).
    setupFiles: ['./vitest.setup.ts', './vitest.unit.setup.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      reportsDirectory: './coverage',
      // Still emit the lcov report when some tests fail; otherwise one failing
      // test zeroes the whole api coverage upload to SonarCloud.
      reportOnFailure: true,
      include: ['src/**/*.ts', 'plugins/**/*.ts'],
      exclude: [
        'src/**/__tests__/**',
        'plugins/**/__tests__/**',
        // Bootstrap entry: dotenv import-order, buildApp(), listen() and the
        // shutdown hooks. Nothing here is meaningfully unit-testable — it is
        // exercised by actually starting the app.
        'src/server.ts',
        // One-off operational CLI commands. Their real logic lives in the pure
        // modules they call (e.g. classify_item), which are tested directly.
        'src/scripts/**',
      ],
    },
  },
  resolve: {
    alias: {
      '@': new URL('./src', import.meta.url).pathname,
      '@api': new URL('./', import.meta.url).pathname,
      '@dpg/auth': new URL('../../packages/auth/src', import.meta.url).pathname,
      '@dpg/notification': new URL(
        '../../packages/notification/src',
        import.meta.url,
      ).pathname,
      '@dpg/schemas': new URL('../../packages/schemas/src', import.meta.url)
        .pathname,
      '@dpg/config': new URL('../../packages/config/src', import.meta.url)
        .pathname,
      '@dpg/database': new URL('../../packages/database/src', import.meta.url)
        .pathname,
      '@dpg/match_score': new URL(
        '../../packages/match_score/src',
        import.meta.url,
      ).pathname,
    },
  },
});
