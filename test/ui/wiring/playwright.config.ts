import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "@playwright/test";

/**
 * The cases a UI test must see fail, run on their own by dialogs.spec.ts (« the failures are the right ones ») so that it can
 * read what made them fail: the JSON report on stdout. No server, one Chromium; their results go to WIRING_OUTPUT (the run
 * directory of the UI suite) or the system's temporary folder, never to the repository.
 */
export default defineConfig({
  testDir: ".",
  testMatch: "*.case.ts",
  timeout: 15_000,
  retries: 0,
  workers: 1,
  reporter: [["json"]],
  outputDir: join(process.env.WIRING_OUTPUT ?? tmpdir(), "ui-wiring-results"),
  use: { browserName: "chromium", trace: "off", screenshot: "off" },
});
