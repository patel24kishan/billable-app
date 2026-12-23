import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'jsdom',
    include: ['tests/**/*.test.js'],
    setupFiles: ['tests/setup.js'],
    // A developer's .env.local must not turn sync on in the tests: they start from
    // "not configured" and pass their own client id where they need one.
    env: { VITE_GOOGLE_WEB_CLIENT_ID: '' }
  }
});
