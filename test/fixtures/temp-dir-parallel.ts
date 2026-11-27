/**
 * Used by core-temp-dir.test.ts only (not a `.test.ts`, so the suite does not pick it up): a test that starts a child that
 * lives until it is killed, reports its pid, then waits for the interruption of the `mocha --parallel` run that executes it.
 */
import { spawn } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function body(name: string): void {
  describe(`temp-dir parallel fixture ${name}`, () => {
    it("starts a child and waits to be interrupted", async function () {
      this.timeout(120_000);
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      // published whole: written under a name the reader skips (a leading dot), then renamed
      const hidden = join(process.env.PIDS_DIR!, `.${name}`);
      writeFileSync(hidden, String(child.pid));
      renameSync(hidden, join(process.env.PIDS_DIR!, name));
      await new Promise((resolve) => setTimeout(resolve, 100_000));
    });
  });
}
