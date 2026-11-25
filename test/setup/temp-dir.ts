/**
 * Mocha root hooks: every temporary directory a test creates with `mkdtemp(join(tmpdir(), ...))` lands in one directory
 * made for the run, removed when the run ends. Without it each suite left about a hundred `light-*` directories in the
 * system temporary directory, never deleted. `os.tmpdir()` reads TMPDIR on each call, so setting it here (this file is
 * required before the test files) is enough, and child processes inherit it.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const previous = process.env.TMPDIR;
const runDir = mkdtempSync(join(tmpdir(), "light-mocha-"));
process.env.TMPDIR = runDir;

let removed = false;
const remove = (): void => {
  if (removed) return;
  removed = true;
  if (previous === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = previous;
  rmSync(runDir, { recursive: true, force: true });
};
// "exit" also covers a failed run or a watch that is interrupted; the hook below covers the normal end
process.on("exit", remove);

export const mochaHooks = { afterAll: remove };
