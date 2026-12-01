import { cpSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import path from "node:path";

/** The file operations a move needs, injectable so the cross-volume fallback is testable without a second volume. */
export interface MoveOps {
  rename(from: string, to: string): void;
  copy(from: string, to: string): void;
  remove(target: string): void;
}

const NODE_OPS: MoveOps = {
  rename: renameSync,
  copy: (from, to) => cpSync(from, to, { recursive: true }),
  remove: (target) => rmSync(target, { recursive: true, force: true }),
};

/**
 * Moves a folder into a « deleted » bin (data/backups/deleted, deleted-venues), recoverable by hand. The entry keeps
 * `name` as given (callers pass an already validated id, never a slug of it), with `-2`, `-3`… added when it is taken.
 * A bin on another volume than the folder (EXDEV) is reached by copy then removal. Returns the entry's full path.
 */
export function moveToDeleted(source: string, bin: string, name: string, ops: MoveOps = NODE_OPS): string {
  mkdirSync(bin, { recursive: true });
  let target = path.join(bin, name);
  for (let i = 2; existsSync(target); i++) target = path.join(bin, `${name}-${i}`);
  try {
    ops.rename(source, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    try {
      ops.copy(source, target);
    } catch (copyError) {
      ops.remove(target); // never leave half a copy that a later move would number around
      throw copyError;
    }
    ops.remove(source);
  }
  return target;
}
