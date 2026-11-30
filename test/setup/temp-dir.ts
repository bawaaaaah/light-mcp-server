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
 * - The marker is next to the directory and is left at exit after a signal, or when the descendants could not be listed
 *   (Windows, `ps` failing): a survivor may recreate the directory, and the sweep, once the marker is an hour old and its
 *   pid dead, removes it again.
 * - In --watch mode this file is loaded once: `afterAll` empties the directory at the end of every cycle, and `beforeAll`
 *   sweeps dead runs again.
 */
import { constants } from "node:os";
import { descendantsOf, killPid } from "./kill-pid.js";
import { clearRunDir, makeRunDir, removeRunDir, removeRunsOf, sweepDeadRuns, testRoot } from "./temp-root.js";

const outerRoot = testRoot(); // before TMPDIR moves: it is fixed by the first call
const runDir = makeRunDir("mocha");
process.env.TMPDIR = process.env.TEMP = process.env.TMP = runDir;

/** Kills them; false when they could not be listed, so a survivor may still write into the directory. */
const killed = new Set<number>(); // what the pool terminates after this has run does not get to remove its own run
const killDescendants = (): boolean => {
  const pids = descendantsOf(process.pid);
  for (const pid of pids ?? []) if (killPid(pid, "SIGKILL")) killed.add(pid);
  return pids !== undefined;
};

process.on("exit", () => {
  // the marker stays unless every descendant is known to be dead: the next sweep then removes what a survivor recreates
  removeRunDir(runDir, !killDescendants() || signalled);
  try {
    removeRunsOf(killed); // the runs of the workers it killed
  } catch {
    // an unreadable root: they are swept later
  }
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

// The runs of dead processes in the root outside this one, swept when the process loads this file, before any test.
// Under `--parallel` the hooks run in the workers, whose root is inside their coordinator's run: the coordinator, which
// loads this file first, is the one that sweeps the outer root. `--watch` sweeps again at every cycle (see the hook).
const sweep = (): void => {
  try {
    sweepDeadRuns(outerRoot);
  } catch {
    // an unreadable root only means no sweep
  }
};
sweep();

export const mochaHooks = {
  beforeAll: sweep,
  afterAll(): void {
    clearRunDir(runDir);
  },
};
