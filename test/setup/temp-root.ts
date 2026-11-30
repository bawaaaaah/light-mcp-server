/**
 * The temporary root reserved for this project's tests: `<tmpdir>/light-mcp-server-tests-<uid>/`. Every directory the
 * tests make for themselves (the mocha run, the UI server, the Playwright run) is a run directory under it, with an
 * `<name>.owner` marker file NEXT to it (pid, start date, token). The creator removes its run when it exits. A run that
 * nothing could remove (SIGKILL, a crash) is swept by the next start: only when its marker names a dead pid AND the marker
 * is more than an hour old. Nothing here ever lists the system temporary directory, which can hold a huge number of entries.
 *
 * Accepted limits (a simple mechanism, on purpose; the leak it ends was 1.2 million directories):
 * - two UI servers started by hand on the same UI_RUN_DIR are not kept apart;
 * - a run whose pid was taken over by another process stays until that process ends (the pid looks alive);
 * - a server suspended for hours is never touched while its pid lives, and a killed one is swept an hour after its run began.
 * Threat model: the root is private (0700), so only this same user can swap a path under it, and that user can already delete
 * everything the tests touch; a link slipped between two removals is therefore not defended against.
 * A creator that dies between making a run directory and its marker leaves a directory without marker, which is never swept.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, closeSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const OWNER = ".owner";
const STALE_MS = 60 * 60 * 1000;
const marker = (dir: string): string => `${dir}${OWNER}`;
const RUN_DIR = /^[a-z]+-[A-Za-z0-9]+$/;

/** The project's root. Created private (0700) and refused if it is not a plain directory of this user. */
export function testRoot(): string {
  // fixed at the first call: the mocha setup then points TMPDIR inside a run directory, and the root must not follow it
  cachedRoot ??= createRoot();
  return cachedRoot;
}
let cachedRoot: string | undefined;

/**
 * The root for a temporary directory `tmp`. A mocha worker inherits its coordinator's TMPDIR, which is a run of this very
 * root: its own run goes directly under the same root (judged on its own marker, never inside, and so never swept with, the
 * coordinator's run).
 */
export function rootUnder(tmp: string, name: string): string {
  const parent = dirname(tmp);
  return join(basename(parent) === name && RUN_DIR.test(basename(tmp)) ? dirname(parent) : tmp, name);
}

function createRoot(): string {
  const uid = process.getuid?.();
  // resolved: a relative TMPDIR would point somewhere else for a child started with another cwd
  const name = `light-mcp-server-tests-${uid ?? "user"}`;
  const root = rootUnder(resolve(tmpdir()), name);
  const created = mkdirSync(root, { recursive: true, mode: 0o700 }); // undefined when the root was already there
  const stat = lstatSync(root);
  if (!stat.isDirectory() || (uid !== undefined && stat.uid !== uid)) throw new Error(`${root} is not a directory of this user: refusing to use it`);
  // A root that already existed and that group or others can write to may hold entries they planted (a name, a dead pid and
  // a marker are all it takes to have a directory removed). Tightening the mode would not make its content ours: it is
  // refused, before anything is swept.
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
 * Removes the runs whose marker names a dead pid and is more than an hour old, and the marker with them; the temporary
 * files of a creation that was interrupted go too. The root holds only our own entries, so listing it is cheap.
 */
export function sweepDeadRuns(root: string, now = Date.now()): void {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    try {
      const file = join(root, entry.name);
      const pending = /^([a-z]+-[A-Za-z0-9]+)\.owner\.(\d+)\.tmp$/.exec(entry.name); // see makeRunDir
      if (pending) {
        if (!alive(Number(pending[2]))) rmSync(file, { force: true });
        continue;
      }
      if (!entry.name.endsWith(OWNER)) continue;
      const name = entry.name.slice(0, -OWNER.length);
      const pid = ownerPid(file);
      if (pid === undefined || alive(pid) || !RUN_DIR.test(name) || now - statSync(file).mtimeMs <= STALE_MS) continue;
      const dir = join(root, name);
      const stat = lstatSync(dir, { throwIfNoEntry: false }); // first: a link is never entered
      if (stat?.isSymbolicLink()) unlinkSync(dir); // the link only, never its target
      else if (stat?.isDirectory()) remove(dir);
      rmSync(file, { force: true });
    } catch {
      // this entry only: the sweep goes on
    }
  }
}

const ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
/** The creator's pid, the time in ms and some chance: a name is not given out twice, whatever sweeps in between. */
const suffix = (): string => `${process.pid.toString(36)}${Date.now().toString(36)}${Array.from(randomBytes(4), (byte) => ALPHABET[byte % ALPHABET.length]).join("")}`;

/**
 * A new run directory `<kind>-<pid><time><chance>` in the root, owned by this process: the directory is created first and
 * exclusively (a homonym that exists is never given a marker, which would let it be removed), then its marker, written
 * whole to a temporary file (created exclusively too) and hard-linked, so it never exists half written or over another.
 * A creator that dies between the two leaves a directory without marker, which is never swept (accepted: it is empty).
 * `suffixOf` is for the tests.
 */
export function makeRunDir(kind: string, suffixOf: () => string = suffix): string {
  const root = testRoot();
  for (let attempt = 0; attempt < 20; attempt++) {
    const dir = join(root, `${kind}-${suffixOf()}`);
    try {
      mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
    let discard: (() => void) | undefined;
    try {
      discard = writeNewFile(`${marker(dir)}.${process.pid}.tmp`, JSON.stringify({ pid: process.pid, started: new Date().toISOString(), token: randomUUID() }));
      linkSync(`${marker(dir)}.${process.pid}.tmp`, marker(dir));
      return dir;
    } catch (error) {
      rmSync(dir, { recursive: true, force: true }); // ours, just made
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    } finally {
      discard?.(); // only a temporary file this call created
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
 * Removes a run directory made by `makeRunDir` (possibly by another process); anything else is left alone. The marker
 * goes with it, unless `keepMarker`: a process that outlives this call may recreate the directory, and the sweep, seeing
 * the pid dead once the marker is old enough, removes it again.
 */
export function removeRunDir(dir: string, keepMarker = false): void {
  try {
    const full = assertRunDir(dir);
    remove(full);
    if (!keepMarker) rmSync(marker(full), { force: true });
  } catch {
    // not ours, or already gone
  }
}

/** Removes the runs made by these processes (mocha workers killed before their own exit could remove them). */
export function removeRunsOf(pids: Set<number>): void {
  if (pids.size === 0) return;
  const root = testRoot();
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(OWNER)) continue;
    const pid = ownerPid(join(root, entry.name));
    if (pid !== undefined && pids.has(pid)) removeRunDir(join(root, entry.name.slice(0, -OWNER.length)));
  }
}

/** Removes the given entries of a run directory, which is checked at this moment (never through a link that replaced it). */
export function removeInRun(dir: string, names: string[]): void {
  const full = assertRunDir(dir);
  for (const name of names) rmSync(join(full, name), { recursive: true, force: true });
}

/** Empties a run directory but keeps it (one watch cycle ends, the run goes on). Refuses a path that is not a run directory, a symlink included. */
export function clearRunDir(dir: string): void {
  const full = assertRunDir(dir);
  for (const name of readdirSync(full)) remove(join(full, name));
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
