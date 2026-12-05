import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { readExactJson, isRawJson } from "./exact-json.js";
import { ID_RE, stableStringify, type Collection, type FolderStore } from "./store.js";
import { writeWhole } from "../venue/library.js";

export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) && !isRawJson(value);
}

interface GuardedEntity {
  raw: Record<string, unknown>;
  verify: () => void;
  publish(bytes: Buffer): void;
}

/** Compare known fields with live state, then recheck bytes and permissions immediately before publication. */
export function readGuardedEntity<T extends { id: string }>(
  store: FolderStore, collection: Collection<T>, before: T, changed: () => Error,
): GuardedEntity {
  store.assertAvailable();
  if (!ID_RE.test(before.id)) throw changed();
  const relative = path.join(collection.name, before.id + ".json");
  const file = path.join(store.root, relative);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile()) throw changed();
  const previous = readFileSync(file);
  const text = previous.toString("utf8");
  let raw: unknown;
  let known: T;
  try {
    known = collection.validate(JSON.parse(text));
    raw = readExactJson(text);
  } catch { throw changed(); }
  if (stableStringify(known) !== stableStringify(before)) throw changed();
  if (!isJsonObject(raw)) throw changed();
  const verify = () => {
    const current = lstatSync(file, { throwIfNoEntry: false });
    if (!current?.isFile() || current.mode !== stat.mode || !readFileSync(file).equals(previous)) throw changed();
  };
  return {
    raw, verify,
    publish(bytes) {
      const stamp = store.backup(relative, file, undefined, previous);
      try { writeWhole(file, bytes, false, verify, stat.mode & 0o777); }
      catch (error) {
        if (stamp) store.discardBackup(stamp, relative);
        throw error;
      }
    },
  };
}
