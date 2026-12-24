import 'dotenv/config';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    setupFiles: ['tests/setup.ts'],
    testTimeout: 20000,
    hookTimeout: 20000,
    fileParallelism: false,
    env: {
      NODE_ENV: 'test',
      DATABASE_URL:
        process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/tomato_live_test',
      REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/1',
      JWT_SECRET: 'test-secret-0123456789abcdef',
      PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
      EVAL_HOOKS_ENABLED: 'true',
      // Tests never call the real API.
      GEMINI_API_KEY: '',
      LOG_LEVEL: 'silent',
    },
  },
});
