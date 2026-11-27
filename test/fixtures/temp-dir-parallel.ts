/**
 * Used by core-temp-dir.test.ts only (not a `.test.ts`, so the suite does not pick it up): a test that starts a long-lived
 * child, reports its pid, then waits for the interruption of the `mocha --parallel` run that executes it.
 */
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

export function body(name: string): void {
  describe(`temp-dir parallel fixture ${name}`, () => {
    it("starts a child and waits to be interrupted", async function () {
      this.timeout(60_000);
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
      writeFileSync(join(process.env.PIDS_DIR!, name), String(child.pid));
      await new Promise((resolve) => setTimeout(resolve, 30_000));
    });
  });
}
