import { defineConfig } from "@playwright/test";

/** Smoke test: fake-z1 + server + built web app (`pnpm --filter web e2e` builds first). */
export default defineConfig({
  testDir: "./e2e",
  outputDir: "./test-results/.artifacts",
  globalSetup: "./e2e/global-setup.ts",
  workers: 1,
  fullyParallel: false,
  timeout: 60000,
  reporter: [["list"]],
  use: {
    browserName: "chromium",
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    launchOptions: { args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] },
  },
});
