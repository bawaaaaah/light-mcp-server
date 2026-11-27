/**
 * The temporary root reserved for this project's tests: `<tmpdir>/light-mcp-server-tests-<uid>/`. Every directory the
 * tests make for themselves (the mocha run, the UI server, the Playwright run) is a run directory under it, with an
 * `<name>.owner` marker file NEXT to it (pid, start date, token): a process that outlives its run and recreates the
 * directory after its removal does not take the marker away with it. Only a run directory that has a marker whose pid is
 * dead is ever removed recursively, and only from this root: nothing here ever lists or sweeps the system temporary directory, which
 * can hold a huge number of entries and files that are not ours.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync, openSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const OWNER = ".owner";
/** A dead run's marker outlives its directory by this long, counted from the last time its owner was seen alive (the marker's
 * mtime, refreshed every MARKER_REFRESH_MS): a survivor (a child that outlived its parent, with no way to kill it under
 * Windows) may recreate the directory, and the next sweep must still find the marker to remove it again. */
const MARKER_GRACE_MS = 60 * 60 * 1000;
const MARKER_REFRESH_MS = 10 * 60 * 1000;
const LOCK_REFRESH_MS = 10 * 1000;
const LOCK_STALE_MS = 60 * 1000;
const marker = (dir: string): string => `${dir}${OWNER}`;
const RUN_DIR = /^[a-z]+-[A-Za-z0-9]{6}$/;

/** The project's root. Created private (0700) and refused if it is not a plain directory of this user. */
export function testRoot(): string {
  // fixed at the first call: the mocha setup then points TMPDIR inside a run directory, and the root must not follow it
  cachedRoot ??= createRoot();
  return cachedRoot;
}
let cachedRoot: string | undefined;

function createRoot(): string {
  const uid = process.getuid?.();
  // resolved: a relative TMPDIR would point somewhere else for a child started with another cwd
  const root = join(resolve(tmpdir()), `light-mcp-server-tests-${uid ?? "user"}`);
  const created = mkdirSync(root, { recursive: true, mode: 0o700 }); // undefined when the root was already there
  const stat = lstatSync(root);
  if (!stat.isDirectory() || (uid !== undefined && stat.uid !== uid)) throw new Error(`${root} is not a directory of this user: refusing to use it`);
  // A root that already existed and that group or others can write to may hold entries they planted (a name, a dead pid and
  // a marker are all it takes to have a directory removed). Tightening the mode would not make its content ours: it is
  // refused, before anything is swept. The user removes it by hand.
  if (uid !== undefined && created === undefined && (stat.mode & 0o022) !== 0) {
    throw new Error(`${root} is writable by others, so what it holds cannot be trusted: refusing to use or sweep it. Stop the test runs in progress, move it aside (mv it to another name) to look at its content, then run again: a private one is created.`);
  }
  if (uid !== undefined && created !== undefined && (stat.mode & 0o777) !== 0o700) chmodSync(root, 0o700); // just made by us, with an umask that took rights from its owner
  return root;
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

const remove = (dir: string): void => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });

/** The pid in a marker file, or undefined when it is not a valid marker. */
function ownerPid(file: string): number | undefined {
  try {
    const owner = JSON.parse(readFileSync(file, "utf8")) as { pid?: unknown; token?: unknown };
    return typeof owner.pid === "number" && Number.isInteger(owner.pid) && owner.pid > 0 && typeof owner.token === "string" ? owner.pid : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Is this lock file held? Its pid must be alive AND its mtime recent: the holder refreshes the file every LOCK_REFRESH_MS,
 * so a pid recycled by an unrelated process, after the holder died without removing it, does not keep a directory for ever.
 */
function lockHeld(file: string, pid: number, now = Date.now()): boolean {
  try {
    return alive(pid) && now - statSync(file).mtimeMs < LOCK_STALE_MS;
  } catch {
    return false;
  }
}

/** A live process holding the run directory (see lockRunDir), if any. */
function liveLockHolder(dir: string): number | undefined {
  try {
    for (const name of readdirSync(dir)) {
      const pid = Number(/^server\.lock\.(\d+)$/.exec(name)?.[1]);
      if (pid > 0 && lockHeld(join(dir, name), pid)) return pid;
    }
  } catch {
    // not a readable directory: nobody holds it
  }
  return undefined;
}

/**
 * Removes the run directories whose process is dead (also one recreated by a survivor), and the markers of those that are
 * gone for longer than MARKER_GRACE_MS; the temporary files of a creation that was interrupted go too. The root holds only
 * our own entries, so listing it is cheap.
 */
export function sweepDeadRuns(root: string, now = Date.now()): void {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    try {
      const file = join(root, entry.name);
      const pending = /^([a-z]+-[A-Za-z0-9]{6})\.owner\.(\d+)\.tmp$/.exec(entry.name); // see makeRunDir
      if (pending) {
        if (!alive(Number(pending[2]))) rmSync(file, { force: true });
        continue;
      }
      if (!entry.name.endsWith(OWNER)) continue;
      const name = entry.name.slice(0, -OWNER.length);
      const pid = ownerPid(file);
      if (pid === undefined || alive(pid) || !RUN_DIR.test(name)) continue;
      const dir = join(root, name);
      if (liveLockHolder(dir) !== undefined) continue; // a server of a dead runner is still using it; it removes it on its way out
      const entryStat = lstatSync(dir, { throwIfNoEntry: false });
      if (entryStat?.isSymbolicLink()) unlinkSync(dir); // the link only, never its target
      else if (entryStat?.isDirectory()) remove(dir);
      if (!lstatSync(dir, { throwIfNoEntry: false }) && now - statSync(file).mtimeMs > MARKER_GRACE_MS) rmSync(file, { force: true });
    } catch {
      // this entry only: the sweep goes on
    }
  }
}

const refreshTimers = new Map<string, NodeJS.Timeout>();
/** How many run directories of this process still have their marker refreshed (for the tests). */
export const refreshTimerCount = (): number => refreshTimers.size;

const ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const suffix = (): string => Array.from(randomBytes(6), (byte) => ALPHABET[byte % ALPHABET.length]).join("");

/**
 * A new run directory `<kind>-XXXXXX` in the root, owned by this process; dead runs are swept first. The name is reserved
 * by creating its marker first, exclusively (written whole to a temporary file, then hard-linked: it never exists half
 * written, and never over another), and only then the directory: whatever interrupts this, a directory has its marker.
 */
export function makeRunDir(kind: string): string {
  const root = testRoot();
  sweepDeadRuns(root);
  for (let attempt = 0; attempt < 20; attempt++) {
    const dir = join(root, `${kind}-${suffix()}`);
    const temporary = `${marker(dir)}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify({ pid: process.pid, started: new Date().toISOString(), token: randomUUID() }), { mode: 0o600 });
    try {
      linkSync(temporary, marker(dir));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    } finally {
      unlinkSync(temporary);
    }
    try {
      mkdirSync(dir, { mode: 0o700 });
      // the marker's mtime says when its owner was last alive: the grace period of a dead run starts from there
      const timer = setInterval(() => {
        try {
          const now = new Date();
          utimesSync(marker(dir), now, now);
        } catch {
          // the marker is gone: the run was removed
        }
      }, MARKER_REFRESH_MS);
      timer.unref();
      refreshTimers.set(dir, timer);
      return dir;
    } catch (error) {
      rmSync(marker(dir), { force: true }); // the name was taken by something that is not ours
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  throw new Error(`no free run directory name in ${root}`);
}

/** Throws unless `dir` (of the given kind, when one is asked) is a marked run directory directly under the root: the only kind of directory this module removes. */
export function assertRunDir(dir: string, kind?: string): string {
  const full = resolve(dir);
  const root = testRoot();
  if (kind !== undefined && !full.startsWith(join(root, `${kind}-`))) throw new Error(`${dir} is not a ${kind} run directory of ${root}`);
  if (resolve(full, "..") !== root || !RUN_DIR.test(full.slice(root.length + 1)) || ownerPid(marker(full)) === undefined || lstatSync(full).isSymbolicLink()) {
    throw new Error(`${dir} is not a run directory of ${root}`);
  }
  return full;
}

/**
 * Removes a run directory made by `makeRunDir` (possibly by another process); anything else is left alone. The marker goes
 * with it only when the directory is really gone, unless `keepMarker`: a process that outlives this call may still
 * recreate the directory, and the next run's sweep, seeing the pid dead, removes it and then the marker.
 */
export function removeRunDir(dir: string, keepMarker = false): void {
  const timer = refreshTimers.get(resolve(dir));
  if (timer) clearInterval(timer);
  refreshTimers.delete(resolve(dir));
  try {
    const full = assertRunDir(dir);
    remove(full);
    if (!keepMarker && !existsSync(full)) rmSync(marker(full), { force: true });
  } catch {
    // not ours, or already gone
  }
}

/** Empties a run directory but keeps it (one watch cycle ends, the run goes on). Refuses a path that is not a run directory, a symlink included. */
export function clearRunDir(dir: string): void {
  const full = assertRunDir(dir);
  for (const name of readdirSync(full)) remove(join(full, name));
}

const sleep = (ms: number): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Reserves a directory for one process at a time, with one file per claimant: `server.lock.<pid>`, written whole to a
 * temporary file and renamed into place. Files of dead pids are removed. A claimant holds the directory only when its own
 * is the only file left of a live holder (a live pid whose file is refreshed: see lockHeld); otherwise (a live holder, or several claimants at once) it removes its own,
 * waits 10 to 50 ms at random and tries again, up to 20 times, then throws. Two claimants cannot both hold: whichever
 * wrote its file last sees the other's. A tie costs nobody the lock for good, as the random waits break it. A sequential
 * restart finds the lock released. Returns the release function (it removes this process's file).
 */
export function lockRunDir(dir: string): () => void {
  const full = assertRunDir(dir);
  const mine = join(full, `server.lock.${process.pid}`);
  const release = (): void => rmSync(mine, { force: true });
  let other = 0;
  for (let attempt = 0; attempt < 20; attempt++) {
    if (attempt > 0) sleep(10 + Math.random() * 40);
    writeFileSync(`${mine}.tmp`, String(process.pid), { mode: 0o600 });
    renameSync(`${mine}.tmp`, mine);
    const others: number[] = [];
    for (const name of readdirSync(full)) {
      const pid = Number(/^server\.lock\.(\d+)$/.exec(name)?.[1]);
      if (!(pid > 0) || pid === process.pid) continue;
      if (lockHeld(join(full, name), pid)) others.push(pid);
      else rmSync(join(full, name), { force: true });
    }
    if (others.length === 0) {
      // the heartbeat that tells a living holder from a recycled pid (see lockHeld)
      const beat = setInterval(() => {
        try {
          const now = new Date();
          utimesSync(mine, now, now);
        } catch {
          // the lock is gone
        }
      }, LOCK_REFRESH_MS);
      beat.unref();
      return () => {
        clearInterval(beat);
        release();
      };
    }
    other = others[0]!;
    release(); // a holder, or a tie: step aside and try again
  }
  throw new Error(`${dir} is in use by process ${other}`);
}

/**
 * Writes a file that must not exist yet (`wx`: never truncates or follows what is there). Returns what removes it, which
 * deletes the file only because this call created it.
 */
export function writeNewFile(path: string, data: Buffer | string): () => void {
  const fd = openSync(path, "wx", 0o600);
  try {
    writeFileSync(fd, data);
  } catch (error) {
    rmSync(path, { force: true }); // created by this call, half written: nothing else would remove it
    throw error;
  } finally {
    closeSync(fd);
  }
  return () => rmSync(path, { force: true });
}
