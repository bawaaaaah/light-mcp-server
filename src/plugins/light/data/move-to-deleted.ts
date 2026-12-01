import { cpSync, lstatSync, mkdirSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import { say } from "../../../core/lang.js";

/** The file operations a move needs, injectable so the cross-volume fallback is testable without a second volume. */
export interface MoveOps {
  rename(from: string, to: string): void;
  copy(from: string, to: string): void;
  remove(target: string): void;
}

/** The real file operations (what the tests build their injected ones from). */
export const NODE_OPS: MoveOps = {
  rename: renameSync,
  copy: (from, to) => cpSync(from, to, { recursive: true, verbatimSymlinks: true }), // a link is copied as it is, a relative one stays relative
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
  for (let i = 2; lstatSync(target, { throwIfNoEntry: false }); i++) // lstat: a broken link is a taken name too
    target = path.join(bin, `${name}-${i}`);
  try {
    ops.rename(source, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    try {
      ops.copy(source, target);
    } catch (copyError) {
      try {
        ops.remove(target); // never leave half a copy that a later move would number around
      } catch {
        // the copy's own error is the one to report, not that of its cleanup
      }
      throw copyError;
    }
    try {
      ops.remove(source);
    } catch (removeError) {
      const entry = path.relative(path.dirname(bin), target);
      throw new Error(
        say(
          `la copie complète est en corbeille (${entry}), mais le dossier d'origine n'a pas pu être retiré : ${(removeError as Error).message}. Le retirer à la main.`,
          `the full copy is in the bin (${entry}), but the original folder could not be removed: ${(removeError as Error).message}. Remove it by hand.`,
        ),
        { cause: removeError },
      );
    }
  }
  return target;
}
