import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: ['packages/*/test/**/*.test.ts', 'test/unit/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        test: {
          // Reads a real Cloud ALM tenant; skipped unless one is configured.
          name: 'contract',
          include: ['packages/*/contract/**/*.test.ts'],
          environment: 'node',
          testTimeout: 60_000,
        },
      },
      {
        test: {
          // Needs the local PostgreSQL: npm run db:up
          name: 'integration',
          include: ['test/integration/**/*.test.ts'],
          environment: 'node',
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
      {
        test: {
          // The UI in a real browser: needs the local PostgreSQL, the built UI (npm run
          // ui:build), Chrome on this machine, and SAP's delivery network for UI5.
          name: 'ui',
          include: ['test/ui/**/*.test.ts'],
          environment: 'node',
          testTimeout: 120_000,
          hookTimeout: 120_000,
        },
      },
      {
        test: {
          // Kills the backend during a run, again and again: needs the local PostgreSQL, and
          // takes minutes. See test/kill/kill.test.ts.
          name: 'kill',
          include: ['test/kill/**/*.test.ts'],
          environment: 'node',
          testTimeout: 3_600_000,
          hookTimeout: 300_000,
        },
      },
    ],
  },
});
