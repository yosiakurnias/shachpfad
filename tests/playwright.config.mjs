import { defineConfig } from '@playwright/test';

const PORT = 4173;

export default defineConfig({
  testDir: './specs',
  fullyParallel: true,
  reporter: [['list']],
  use: {
    baseURL: `http://127.0.0.1:${PORT}/`,
    browserName: 'chromium',
    headless: true,
  },
  webServer: [
    { command: `node serve.mjs ${PORT}`, url: `http://127.0.0.1:${PORT}/index.html`, reuseExistingServer: !process.env.CI },
    // GitHub-Pages-like static hosting under a subpath (see specs/pages.spec.mjs)
    { command: `node serve.mjs ${PORT + 1} --base /shachpfad/`, url: `http://127.0.0.1:${PORT + 1}/shachpfad/index.html`, reuseExistingServer: !process.env.CI },
  ],
  projects: [
    { name: 'desktop', use: { viewport: { width: 1280, height: 800 } } },
    { name: 'phone', use: { viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 } },
  ],
});
