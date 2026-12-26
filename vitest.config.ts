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
          // Against real services (Cloud ALM, GitHub, ARC-1); each file is skipped unless its
          // service is configured, and fails instead with ECF_CONTRACT_REQUIRED=1.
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
          // Every file starts a backend with its own connections to the one database, which
          // takes a hundred: four files at a time, however many cores the machine has.
          maxWorkers: 4,
          // Projects with different numbers of workers run one after the other: this one after
          // those that need no database.
          sequence: { groupOrder: 1 },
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
