/**
 * Every temporary directory a test creates with `mkdtemp(join(tmpdir(), ...))` lands in one run directory of the
 * project's temporary root (see temp-root.ts), removed when the process ends. Without it each full run left about 1100
 * `light-*` directories in the system temporary directory, never deleted. `os.tmpdir()` reads TMPDIR (TEMP and TMP on
 * Windows) on each call, so setting them here is enough (this file is required before the test files), and child
 * processes inherit them. Loaded from .mocharc.cjs, so a single test file run with `npx mocha <file>` is covered too.
 *
 * - "exit" does not fire when a signal kills the process: the handlers turn SIGINT, SIGTERM and SIGHUP into an exit.
 * - A test's child still alive at that moment (a spawned worker) would write into the directory again after it is
 *   removed, so every descendant is killed first, at the signal and again at exit. Windows has no `ps`: there the
 *   children are not killed, the removal may fail on a locked file, and the next run sweeps the directory (its pid is dead).
 * - Under `--parallel` the coordinator has its own SIGINT handler that stops the pool and exits: this one then only kills
 *   and leaves the exit to it.
 * - The marker is next to the directory and is left at exit after a signal, or when the descendants could not be listed (Windows, `ps`
 *   failing): a survivor may recreate the directory, and the next sweeps, seeing the pid dead, remove it again until an hour after the owner was last seen alive.
 * - In --watch mode this file is loaded once: `afterAll` empties the directory at the end of every cycle.
 */
import { execFileSync } from "node:child_process";
import { constants } from "node:os";
import { killPid } from "./kill-pid.js";
import { clearRunDir, makeRunDir, removeRunDir, sweepDeadRuns, testRoot } from "./temp-root.js";

const runDir = makeRunDir("mocha");
process.env.TMPDIR = process.env.TEMP = process.env.TMP = runDir;

/** The descendants of this process, or undefined when they cannot be listed (Windows, `ps` failing). */
function descendants(): number[] | undefined {
  if (process.platform === "win32") return undefined;
  try {
    const children = new Map<number, number[]>();
    for (const line of execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8", timeout: 2000 }).split("\n")) {
      const [pid, ppid] = line.trim().split(/\s+/).map(Number);
      if (pid && ppid !== undefined) children.set(ppid, [...(children.get(ppid) ?? []), pid]);
    }
    const found: number[] = [];
    for (let queue = [process.pid]; queue.length; ) {
      const next = queue.flatMap((pid) => children.get(pid) ?? []);
      found.push(...next);
      queue = next;
    }
    return found;
  } catch {
    return undefined;
  }
}
/** Kills them; false when they could not be listed, so a survivor may still write into the directory. */
const killDescendants = (): boolean => {
  const pids = descendants();
  for (const pid of pids ?? []) killPid(pid, "SIGKILL");
  return pids !== undefined;
};

process.on("exit", () => {
  // the marker stays unless every descendant is known to be dead: the next sweep then removes what a survivor recreates
  removeRunDir(runDir, !killDescendants() || signalled);
});
// `on`, not `once`: a second signal (mocha's launcher forwards SIGINT and then SIGTERM) must not kill the process by default
// in the middle of the cleanup
let signalled = false;
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => {
    signalled = true; // children may still be in the middle of a write: the marker stays at exit
    killDescendants();
    const code = 128 + constants.signals[signal];
    if (process.listenerCount(signal) > 1) {
      // another handler (mocha's pool) stops the process; if it never does, this one does
      setTimeout(() => process.exit(code), 2000).unref();
      return;
    }
    process.exit(code);
  });
}

export const mochaHooks = {
  async beforeAll(): Promise<void> {
    await sweepDeadRuns(testRoot()); // the runs of dead processes (asynchronous: a held directory is told by a connection)
  },
  afterAll(): void {
    clearRunDir(runDir);
  },
};
