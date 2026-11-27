/**
 * The temporary root reserved for this project's tests: `<tmpdir>/light-mcp-server-tests-<uid>/`. Every directory the
 * tests make for themselves (the mocha run, the UI server, the Playwright run) is a run directory under it, with an
 * `<name>.owner` marker file NEXT to it (pid, start date, token): a process that outlives its run and recreates the
 * directory after its removal does not take the marker away with it. Only a run directory that has a marker whose pid is
 * dead is ever removed recursively, and only from this root: nothing here ever lists or sweeps the system temporary directory, which
 * can hold a huge number of entries and files that are not ours.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const OWNER = ".owner";
/** A dead run's marker outlives its directory by this long: a survivor (a child that outlived its parent, with no way to
 * kill it under Windows) may recreate the directory, and the next sweep must still find the marker to remove it again. */
const MARKER_GRACE_MS = 60 * 60 * 1000;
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
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const stat = lstatSync(root);
  if (!stat.isDirectory() || (uid !== undefined && stat.uid !== uid)) throw new Error(`${root} is not a directory of this user: refusing to use it`);
  if (uid !== undefined && (stat.mode & 0o777) !== 0o700) chmodSync(root, 0o700); // ours, but made with a looser mode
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
      if (existsSync(dir) && lstatSync(dir).isDirectory()) remove(dir);
      if (!existsSync(dir) && now - statSync(file).mtimeMs > MARKER_GRACE_MS) rmSync(file, { force: true });
    } catch {
      // this entry only: the sweep goes on
    }
  }
}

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
      return dir;
    } catch (error) {
      rmSync(marker(dir), { force: true }); // the name was taken by something that is not ours
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  throw new Error(`no free run directory name in ${root}`);
}

/** Throws unless `dir` is a marked run directory directly under the root: the only kind of directory this module removes. */
export function assertRunDir(dir: string): string {
  const full = resolve(dir);
  const root = testRoot();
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

/**
 * Reserves a directory for one process at a time: `server.lock` created exclusively, with the pid. A second claimant while
 * the holder lives throws; a lock whose holder died is taken over; a sequential restart finds the lock released. Returns
 * the release function (it removes the lock only if it is still ours).
 */
export function lockRunDir(dir: string): () => void {
  const file = join(assertRunDir(dir), "server.lock");
  for (let attempt = 0; ; attempt++) {
    try {
      writeFileSync(file, String(process.pid), { flag: "wx", mode: 0o600 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt > 0) throw error;
      const holder = Number(readFileSync(file, "utf8"));
      if (holder > 0 && holder !== process.pid && alive(holder)) throw new Error(`${dir} is in use by process ${holder}`);
      rmSync(file, { force: true });
    }
  }
  return () => {
    try {
      if (Number(readFileSync(file, "utf8")) === process.pid) rmSync(file, { force: true });
    } catch {
      // already gone
    }
  };
}
