/**
 * Every temporary directory a test creates with `mkdtemp(join(tmpdir(), ...))` lands in one directory made for the run
 * and removed when the process ends. Without it each full run left about 1100 `light-*` directories in the system
 * temporary directory, never deleted. `os.tmpdir()` reads TMPDIR on each call, so setting it here is enough (this file is
 * required before the test files), and child processes inherit it. Loaded from .mocharc.cjs, so a single test file run
 * with `npx mocha <file>` is covered too.
 *
 * - "exit" does not fire when a signal kills the process: the handlers turn SIGINT, SIGTERM and SIGHUP into an exit.
 * - A test's child still alive at that moment (a spawned worker) would write into the directory again after it is
 *   removed, so the exit first kills the children of this process.
 * - Nothing is restored: in --watch mode this file is not loaded again, so the directory must outlive a run.
 * - The directory is named after the pid. A run that nothing could stop (SIGKILL, a crash of the machine) leaves one
 *   behind: the next run removes those whose pid is dead. The system temporary directory can hold a huge number of
 *   entries, so the scan streams it with opendir (never a full listing) and gives up after SCAN_LIMIT entries.
 */
import { execFileSync } from "node:child_process";
import { lstatSync, mkdtempSync, opendirSync, rmSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCAN_LIMIT = 20_000;
// the exact shape mkdtemp gives: a pid, then 6 characters, and nothing else
const RUN_DIR = /^light-mocha-(\d+)-[A-Za-z0-9]{6}$/;
// resolved: a relative TMPDIR would point somewhere else for a child started with another cwd
const base = resolve(tmpdir());

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};
const remove = (dir: string): void => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });

try {
  const dir = opendirSync(base);
  try {
    for (let seen = 0, entry = dir.readSync(); entry && seen < SCAN_LIMIT; entry = dir.readSync(), seen++) {
      const pid = Number(RUN_DIR.exec(entry.name)?.[1]);
      if (!(pid > 0 && pid < 2 ** 31) || !entry.isDirectory() || alive(pid)) continue;
      try {
        const path = join(base, entry.name);
        if (lstatSync(path).uid === process.getuid?.()) remove(path); // another user's leftover on a shared /tmp is not ours
      } catch {
        // this entry only: the scan goes on
      }
    }
  } finally {
    dir.closeSync();
  }
} catch {
  // an unreadable temporary directory only means no sweep
}

const runDir = mkdtempSync(join(base, `light-mocha-${process.pid}-`));
process.env.TMPDIR = runDir;
process.on("exit", () => {
  try {
    execFileSync("pkill", ["-KILL", "-P", String(process.pid)], { stdio: "ignore", timeout: 2000 }); // no match: pkill exits 1
  } catch {
    // nothing to kill
  }
  remove(runDir);
});
// `on`, not `once`: a second signal (mocha's launcher forwards SIGINT and then SIGTERM) must not kill the process by default
// in the middle of the cleanup
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => process.exit(128 + constants.signals[signal]));
