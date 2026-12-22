import { defineConfig } from '@playwright/test';

/**
 * E2E tests drive the real UI in the browser-preview build (SQLite WASM +
 * IndexedDB). The desktop shell (Rust IPC) is covered by `cargo test` and
 * manual installer checks; see docs/testing/README.md.
 */
export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  // One retry in CI only. A test that passes on retry is reported as flaky, and its trace is kept, so
  // the problem stays visible.
  retries: process.env.CI ? 1 : 0,
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'playwright-report' }]],
  use: {
    baseURL: 'http://localhost:1420',
    channel: process.env.PW_CHANNEL ?? (process.platform === 'win32' ? 'msedge' : undefined),
    locale: 'en-US',
    viewport: { width: 1440, height: 900 },
    // Lets environments with a pre-installed Chromium (e.g. CI containers) reuse it.
    launchOptions: process.env.PW_CHROMIUM_PATH ? { executablePath: process.env.PW_CHROMIUM_PATH } : undefined,
    trace: process.env.CI ? 'on-first-retry' : 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  webServer: [
    // The sync server's address is made up: tests answer for it with the relay's own code (tests/relay-server.ts).
    { command: 'npm run dev', url: 'http://localhost:1420', reuseExistingServer: true, timeout: 60_000, env: { VITE_SYNC_RELAY_URL: 'https://relay.example.test' } },
    { command: 'node scripts/mock-ai-server.mjs 11435', url: 'http://127.0.0.1:11435/health', reuseExistingServer: true },
  ],
});
