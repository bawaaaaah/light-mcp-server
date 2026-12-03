import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { defineConfig } from "@playwright/test";
import { makeRunDir, removeRunDir, sweepDeadRuns, testRoot } from "./test/setup/temp-root.js";

// UI_PORT: run on another port when 8799 is taken (the specs read the same variable);
// UI_ARTNET_PORT: the UI server's Art-Net port (16455 by default); the end-to-end suite binds its own ephemeral port.
// UI_SKIP_BUILD=1: serve web/dist as it is, without building it again first. For a second suite run at the same time
// (on other ports): a build empties web/dist, and the pages the first suite loads meanwhile would come back missing.
const port = Number(process.env.UI_PORT ?? 8799);
const skipBuild = process.env.UI_SKIP_BUILD === "1";
// without a build there, every page would answer 404: say why at once instead of every test failing
if (skipBuild && !existsSync(new URL("web/dist/index.html", import.meta.url))) throw new Error("UI_SKIP_BUILD=1 but web/dist/index.html is missing: run `npm run build -w web` first");
// the run directory of the UI server and of the specs: made once by the runner (the workers inherit the variable) and
// removed when the runner exits, which comes after the web server has stopped (globalTeardown runs before it, and the
// server writes again while stopping); it is also the only cleanup where the server is killed without a signal (Windows)
if (!process.env.UI_RUN_DIR) {
  sweepDeadRuns(testRoot()); // the runs of dead processes
  const runDir = makeRunDir("ui");
  process.env.UI_RUN_DIR = runDir;
  process.on("exit", () => removeRunDir(runDir));
}
// On a Mac that protects the data folder of an installed Firefox, Playwright's Firefox stops with « Could not find
// profile folder »: unless MOZ_APP_DATA is given, it gets a folder of its own in the run directory (removed with it)
if (process.platform === "darwin" && !process.env.MOZ_APP_DATA) {
  process.env.MOZ_APP_DATA = join(process.env.UI_RUN_DIR, "firefox-data");
  mkdirSync(process.env.MOZ_APP_DATA, { recursive: true });
}
export default defineConfig({
  testDir: "test/ui",
  testMatch: "*.spec.ts",
  timeout: 30_000,
  retries: 0,
  workers: 1, // one shared server: tests change its state
  fullyParallel: false,
  reporter: [["list"]],
  use: { baseURL: `http://127.0.0.1:${port}`, locale: "fr-FR", screenshot: "only-on-failure", trace: "retain-on-failure" },
  outputDir: "test-results",
  // one list only (a second `projects` key would silently replace the first): the suite runs in Chromium; the specs
  // that must hold in another engine run again there
  projects: [
    { name: "chromium", use: { browserName: "chromium" } },
    // Safari's engine: the specs written for it (its selects are wider than Chromium's, so the 320 px page is measured there too)
    { name: "webkit", testMatch: ["blob-download.spec.ts", "edge-autoscroll.spec.ts", "editor-escape-fields.spec.ts", "lieu-narrow.spec.ts", "mobile-leftovers.spec.ts", "history-edges.spec.ts", "xypad-page-scroll.spec.ts", "page-title-narrow.spec.ts", "checkbox-label-narrow.spec.ts", "sticky-actions.spec.ts", "touch-floor.spec.ts", "plan-touch.spec.ts", "live-dca-phone.spec.ts", "autofocus-touch.spec.ts", "button-select.spec.ts", "edit-tools.spec.ts"], use: { browserName: "webkit" } },
    // Firefox runs only the specs written for a gap between the browsers (its data folder: see MOZ_APP_DATA above)
    { name: "firefox", testMatch: ["hover-peek-browsers.spec.ts", "xypad-page-scroll.spec.ts"], use: { browserName: "firefox" } },
  ],
  webServer: {
    command: `${skipBuild ? "" : "npm run build -w web && "}npx tsx test/ui/server.ts`,
    env: { UI_RUN_DIR: process.env.UI_RUN_DIR, UI_PARENT_PID: String(process.pid), PORT: String(port), UI_ARTNET_PORT: process.env.UI_ARTNET_PORT ?? "16455" },
    url: `http://127.0.0.1:${port}/health`,
    timeout: 120_000,
    reuseExistingServer: false,
    gracefulShutdown: { signal: "SIGTERM", timeout: 10_000 }, // SIGTERM lets the server empty its data; the directory itself is removed by this runner at its exit
  },
});
