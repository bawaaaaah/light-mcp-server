/**
 * The temporary root reserved for this project's tests: `<tmpdir>/light-mcp-server-tests-<uid>/`. Every directory the
 * tests make for themselves (the mocha run, the UI server, the Playwright run) lives in a run directory under it, with an
 * `.owner` marker file (pid, start date, token). Only a run directory that has the marker and whose pid is dead is ever
 * removed recursively, and only from this root: nothing here ever lists or sweeps the system temporary directory, which
 * can hold a huge number of entries and files that are not ours.
 */
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const OWNER = ".owner";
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

/** Is `dir` a run directory of this root that carries a marker? Returns the marker's pid, or undefined. */
function ownerPid(dir: string): number | undefined {
  try {
    const marker = JSON.parse(readFileSync(join(dir, OWNER), "utf8")) as { pid?: unknown; token?: unknown };
    return typeof marker.pid === "number" && Number.isInteger(marker.pid) && marker.pid > 0 && typeof marker.token === "string" ? marker.pid : undefined;
  } catch {
    return undefined;
  }
}

/** Removes the run directories whose process is dead. The root holds only our own entries, so listing it is cheap. */
export function sweepDeadRuns(root: string): void {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !RUN_DIR.test(entry.name)) continue;
    try {
      const dir = join(root, entry.name);
      const pid = ownerPid(dir);
      if (pid !== undefined && !alive(pid)) remove(dir);
    } catch {
      // this entry only: the sweep goes on
    }
  }
}

/** A new run directory `<kind>-XXXXXX` in the root, marked as owned by this process; dead runs are swept first. */
export function makeRunDir(kind: string): string {
  const root = testRoot();
  sweepDeadRuns(root);
  const dir = mkdtempSync(join(root, `${kind}-`));
  writeFileSync(join(dir, OWNER), JSON.stringify({ pid: process.pid, started: new Date().toISOString(), token: randomUUID() }), { mode: 0o600 });
  return dir;
}

/** Throws unless `dir` is a marked run directory directly under the root: the only kind of directory this module removes. */
export function assertRunDir(dir: string): string {
  const full = resolve(dir);
  const root = testRoot();
  if (resolve(full, "..") !== root || !RUN_DIR.test(full.slice(root.length + 1)) || !existsSync(join(full, OWNER)) || lstatSync(full).isSymbolicLink()) {
    throw new Error(`${dir} is not a run directory of ${root}`);
  }
  return full;
}

/** Removes a run directory made by `makeRunDir` (possibly by another process); anything else is left alone. */
export function removeRunDir(dir: string): void {
  try {
    remove(assertRunDir(dir));
  } catch {
    // not ours, or already gone
  }
}

/** Empties a run directory but keeps it and its marker (one watch cycle ends, the run goes on). */
export function clearRunDir(dir: string): void {
  for (const name of readdirSync(dir)) if (name !== OWNER) remove(join(dir, name));
}
