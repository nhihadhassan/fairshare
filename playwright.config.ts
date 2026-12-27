import { defineConfig, devices } from "@playwright/test";

const PORT = Number(process.env.PLAYWRIGHT_PORT ?? 4319);
const BUILD = "node_modules/.demo-build";

export default defineConfig({
  testDir: "./e2e",
  // Not "test" or "spec", which Vitest would pick up.
  testMatch: "*.e2e.ts",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? "line" : [["list"]],
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    locale: "en-CA",
    timezoneId: "America/Toronto",
    trace: "on-first-retry",
    ...(process.env.PLAYWRIGHT_CHANNEL && { channel: process.env.PLAYWRIGHT_CHANNEL }),
  },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"] } },
    { name: "phone", use: { ...devices["Pixel 7"], viewport: { width: 360, height: 740 } } },
  ],
  webServer: {
    // A development build opens the demo ledger. Sign-in keys are emptied so it can never reach a real one.
    command: `npx vite build --logLevel error --outDir ${BUILD} && node e2e/server.mjs ${BUILD} ${PORT}`,
    env: { NODE_ENV: "development", NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "", VITE_CLERK_PUBLISHABLE_KEY: "" },
    url: `http://127.0.0.1:${PORT}`,
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
