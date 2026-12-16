/**
 * Integration-first test setup.
 *
 * The laundry money logic lives largely IN SQL - row locks, unique
 * constraints, ON CONFLICT, CHECK constraints. Mocking the database would test
 * the mock, not the behaviour that protects customer money, so these tests run
 * against a real PostgreSQL database.
 *
 * globalSetup creates and schema-loads a throwaway `*_test` database on the
 * same server the dev stack already runs (scripts/dev-stack.mjs).
 */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/test'],
  testMatch: ['**/*.test.ts'],
  globalSetup: '<rootDir>/test/global-setup.ts',
  setupFiles: ['<rootDir>/test/env.ts'],
  // Money tests use row locks; running files in parallel against one database
  // makes failures non-deterministic.
  maxWorkers: 1,
  testTimeout: 30000,
  clearMocks: true,
};
