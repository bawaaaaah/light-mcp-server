/** Folders under the data root reached without any symbolic link: a link planted in `backups/` must never lead a
 * purge, a backup or a restore into another folder. Every component is checked with lstat from the root. */
import { lstatSync, mkdirSync } from "node:fs";
import path from "node:path";
import { say } from "../../../core/lang.js";

const refused = (full: string) => new Error(say(`Dossier refusé (lien ou fichier) : ${full}`, `Refused folder (a link or a file): ${full}`));

/** The folder `root/parts…` when each component is a real directory; undefined when one is missing. A link or a
 * file on the way throws. `create` makes the missing components, one by one. */
export function realDirectory(root: string, parts: readonly string[], create = false): string | undefined {
  let full = root;
  for (const part of parts) {
    if (!part || part === "." || part === ".." || part.includes("/") || part.includes("\\")) throw refused(path.join(full, part));
    full = path.join(full, part);
    let stat = lstatSync(full, { throwIfNoEntry: false });
    if (!stat && create) {
      mkdirSync(full);
      stat = lstatSync(full);
    }
    if (!stat) return undefined;
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw refused(full);
  }
  return full;
}

/** The regular file `root/parts…`, reached through real directories only; undefined when anything is missing or not plain. */
export function realFile(root: string, parts: readonly string[]): string | undefined {
  try {
    const dir = realDirectory(root, parts.slice(0, -1));
    const leaf = parts.at(-1);
    if (!dir || !leaf) return undefined;
    const full = path.join(dir, leaf);
    return lstatSync(full, { throwIfNoEntry: false })?.isFile() ? full : undefined;
  } catch {
    return undefined;
  }
}
