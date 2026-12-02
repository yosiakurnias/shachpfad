import { defineConfig } from '@playwright/test';
const PORT = 4199;
export default defineConfig({
  testDir: '.',
  testMatch: /.*\.qa\.mjs/,
  fullyParallel: true,
  reporter: [['list']],
  use: { baseURL: `http://127.0.0.1:${PORT}/`, browserName: 'chromium', headless: true },
  webServer: { command: `node ../tests/serve.mjs ${PORT}`, url: `http://127.0.0.1:${PORT}/index.html`, reuseExistingServer: true },
  projects: [
    { name: 'desktop', use: { viewport: { width: 1280, height: 800 } } },
    { name: 'phone', use: { viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 } },
  ],
});
