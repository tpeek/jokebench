import { defineConfig, devices } from "@playwright/test";

// Tests the static build with a small set of fixture jokes, so results never depend on generated data.
export default defineConfig({
  testDir: "tests/e2e",
  fullyParallel: true,
  use: { baseURL: "http://127.0.0.1:4180", channel: process.env.CI ? undefined : "chrome" },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"] } },
    { name: "phone", use: { ...devices["Pixel 7"] } },
  ],
  webServer: {
    command: "export VOTES_DB=:memory:; VITE_DATA=tests/e2e/fixtures VITE_OUT=test-results/site npx vite build apps/web && VITE_OUT=test-results/site npx vite preview apps/web --host 127.0.0.1 --port 4180 --strictPort",
    url: "http://127.0.0.1:4180",
    reuseExistingServer: false,
  },
});
