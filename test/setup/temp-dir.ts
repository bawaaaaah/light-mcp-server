/**
 * Every temporary directory a test creates with `mkdtemp(join(tmpdir(), ...))` lands in one directory made for the run
 * and removed when the process ends. Without it each full run left about 1100 `light-*` directories in the system
 * temporary directory, never deleted. `os.tmpdir()` reads TMPDIR on each call, so setting it here is enough (this file is
 * required before the test files), and child processes inherit it. Loaded from .mocharc.json, so a single test file run
 * with `npx mocha <file>` is covered too.
 *
 * "exit" does not fire when a signal kills the process: the handlers turn SIGINT, SIGTERM and SIGHUP into an exit.
 * Nothing is restored on purpose: in --watch mode this file is not loaded again, so the directory must outlive a run.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join, resolve } from "node:path";

// resolved: a relative TMPDIR would point somewhere else for a child started with another cwd
const runDir = mkdtempSync(join(resolve(tmpdir()), "light-mocha-"));
process.env.TMPDIR = runDir;
process.on("exit", () => rmSync(runDir, { recursive: true, force: true }));
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(signal, () => process.exit(128 + constants.signals[signal]));
