import { defineConfig } from 'vitest/config';
import { TEST_DATABASE_URL } from './test/database.js';

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    include: ['**/*.e2e-spec.ts'],
    globalSetup: './test/global-setup.ts',
    // Set here, these win over .env, so tests never reach the real database.
    env: {
      NODE_ENV: 'test',
      DATABASE_URL: TEST_DATABASE_URL,
      JWT_SECRET: 'only-for-tests-only-for-tests-only-for-tests',
      JWT_EXPIRES_IN: '7d',
      CORS_ORIGIN: 'http://localhost:3001',
    },
  },
});
