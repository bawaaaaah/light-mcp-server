/**
 * Folder-of-text-files store for venues and shows (docs/specs/data-cli-sdk.md):
 *   <root>/<manifest>.json          { schemaVersion, kind, ... }
 *   <root>/<collection>/<id>.json   one object per file
 *
 * - Stable serialization: keys sorted, 2-space indent, trailing newline → git diffs show exactly
 *   what changed; saving twice produces no diff (idempotent).
 * - Atomic writes (temp file + rename); a timestamped backup of the previous version is kept.
 * - Every object is validated with its collection's zod schema on load and on save.
 */
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, existsSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { ZodType } from "zod";
import { historyTime } from "./retention.js";
import { say } from "../../../core/lang.js";

export const SCHEMA_VERSION = 1;

/** JSON with object keys sorted recursively (arrays keep their order). */
export function stableStringify(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === "object" && !(v instanceof Uint8Array)) {
      return Object.fromEntries(
        Object.keys(v as Record<string, unknown>)
          .sort()
          .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
          .map((k) => [k, sort((v as Record<string, unknown>)[k])]),
      );
    }
    return v;
  };
  return JSON.stringify(sort(value), null, 2) + "\n";
}

export const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Turns a label into an id: "Refrain · Wave bleu" → "refrain-wave-bleu". */
export function slugify(label: string): string {
  return (
    label
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "x"
  );
}

function writeAtomic(path: string, text: string): void {
  const tmp = `${path}.tmp-${randomBytes(6).toString("hex")}`;
  writeFileSync(tmp, text, "utf8");
  renameSync(tmp, path);
}

/** An id names its file (put writes `<id>.json`, delete removes it): one read from disk must be a plain id and match. */
function idIssue(id: string, file: string): string | undefined {
  if (!ID_RE.test(id)) return say(`identifiant invalide : « ${id} », objet non chargé`, `invalid id: “${id}”, object not loaded`);
  if (file !== `${id}.json`) return say(`le fichier ne porte pas le nom de son identifiant « ${id} », objet non chargé`, `the file is not named after its id “${id}”, object not loaded`);
  return undefined;
}

/** A file's JSON; a damaged one is named in the error. */
function readJson(path: string, label: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(say(`fichier illisible : ${label} (${(error as Error).message})`, `unreadable file: ${label} (${(error as Error).message})`), { cause: error });
  }
}

export interface ChangeEvent {
  collection: string;
  id: string;
  kind: "put" | "delete";
  /** Set when a write updates precisely one field of an existing object. */
  field?: string;
}

/** Delay before a live value (fader level) reaches the disk: one write after the last move. */
export const LIVE_WRITE_DELAY_MS = 1000;

export class Collection<T extends { id: string }> {
  private readonly items = new Map<string, T>();
  private readonly pendingLive = new Map<string, NodeJS.Timeout>();

  constructor(
    private readonly store: FolderStore,
    readonly name: string,
    /** Its schema, given at its first opening (FolderStore.collection). */
    private readonly schema: ZodType<T, unknown>,
  ) {
    this.reload();
  }

  /** Whether it was opened with this very schema (the reopening guard of FolderStore.collection). */
  hasSchema(schema: ZodType<unknown, unknown>): boolean {
    return this.schema === schema;
  }

  /** A value as this collection would store it (defaults filled in), or the schema's error: nothing written. */
  validate(value: unknown): T {
    return this.schema.parse(value);
  }

  /** Re-reads every object from disk (after an archive was restored). */
  reload(): void {
    this.store.assertAvailable();
    // the disk wins (archive restored, file edited): pending live values are dropped
    this.cancelPendingLive();
    this.items.clear();
    const { store, name, schema } = this;
    const dir = join(store.root, name);
    if (!existsSync(dir)) return;
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
      const parsed = schema.safeParse(readJson(join(dir, file), `${name}/${file}`));
      if (!parsed.success) {
        store.loadErrors.push(`${name}/${file} : ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
        continue;
      }
      const wrong = idIssue(parsed.data.id, file);
      if (wrong) {
        store.loadErrors.push(`${name}/${file} : ${wrong}`);
        continue;
      }
      this.items.set(parsed.data.id, parsed.data);
    }
  }

  /** Why `value`, found in `file` of this collection, would not load; undefined when it would. */
  fileIssue(value: unknown, file: string): string | undefined {
    const parsed = this.schema.safeParse(value);
    if (!parsed.success) return parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ");
    return idIssue(parsed.data.id, file);
  }

  get(id: string): T | undefined {
    return this.items.get(id);
  }

  /** Normalises a value with the collection's schema (defaults applied), without storing it. */
  parse(value: unknown): T {
    return this.schema.parse(value);
  }

  list(): T[] {
    return [...this.items.values()];
  }

  has(id: string): boolean {
    return this.items.has(id);
  }

  put(value: unknown): T {
    this.store.assertAvailable();
    const item = this.schema.parse(value);
    if (!ID_RE.test(item.id)) throw new Error(say(`identifiant invalide : « ${item.id} » (a-z, 0-9, - et _)`, `invalid id: “${item.id}” (a-z, 0-9, - and _)`));
    const dir = join(this.store.root, this.name);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${item.id}.json`);
    const text = stableStringify(item);
    if (existsSync(path)) {
      const previous = readFileSync(path, "utf8");
      if (previous === text) {
        this.items.set(item.id, item);
        return item; // idempotent: no write, no diff
      }
      this.store.backup(`${this.name}/${item.id}.json`, path);
    }
    writeAtomic(path, text);
    this.items.set(item.id, item);
    this.store.emit({ collection: this.name, id: item.id, kind: "put" });
    return item;
  }

  /**
   * Live value (a DCA or fader level moved by hand or MIDI, many times a second): in effect at
   * once, written once after the moves stop, without a backup — it is state, not show design.
   */
  putLive(value: unknown): T {
    this.store.assertAvailable();
    const item = this.schema.parse(value);
    if (!this.items.has(item.id)) return this.put(item);
    this.items.set(item.id, item);
    this.store.emit({ collection: this.name, id: item.id, kind: "put" });
    clearTimeout(this.pendingLive.get(item.id));
    const timer = setTimeout(() => this.flushLive(item.id), LIVE_WRITE_DELAY_MS);
    timer.unref?.();
    this.pendingLive.set(item.id, timer);
    return item;
  }

  cancelPendingLive(): void {
    for (const timer of this.pendingLive.values()) clearTimeout(timer);
    this.pendingLive.clear();
  }

  /** Whether this item has a live value newer than its persisted copy. */
  hasPendingLive(id: string): boolean {
    return this.pendingLive.has(id);
  }

  /** The last saved copy while a new live value is waiting to be written. */
  getPersisted(id: string): T | undefined {
    if (!this.hasPendingLive(id)) return this.get(id);
    if (!ID_RE.test(id)) return undefined;
    try {
      return this.store.readManifest(`${this.name}/${id}.json`, this.schema.optional(), undefined);
    } catch {
      return undefined; // a missing or unreadable copy supplies no persisted value
    }
  }

  /** Adopt a fully validated transaction member already on disk. The caller publishes the
   * store notification once every member and playback snapshot are visible. */
  adoptPersisted(item: T): void {
    this.store.assertAvailable();
    clearTimeout(this.pendingLive.get(item.id));
    this.pendingLive.delete(item.id);
    this.items.set(item.id, item);
  }

  /** A committed batch removed the file; observers see one notification after publication. */
  adoptRemoval(id: string): void {
    this.store.assertAvailable();
    clearTimeout(this.pendingLive.get(id));
    this.pendingLive.delete(id);
    this.items.delete(id);
  }

  /** Writes the pending live values now (shutdown, archive, tests). */
  flushLive(id?: string): void {
    if (this.store.quarantined) return;
    for (const key of id ? [id] : [...this.pendingLive.keys()]) {
      clearTimeout(this.pendingLive.get(key));
      this.pendingLive.delete(key);
      const item = this.items.get(key);
      if (!item) continue;
      const dir = join(this.store.root, this.name);
      mkdirSync(dir, { recursive: true });
      writeAtomic(join(dir, `${key}.json`), stableStringify(item));
    }
  }

  /** Earlier versions of an object: the copies kept when it changed or was deleted, newest first. */
  versions(id: string): { stamp: string; at: string }[] {
    return this.store.history(`${this.name}/${id}.json`);
  }

  /**
   * Objects gone from the collection (deleted) whose last copy the history still holds, newest
   * first: a deletion leaves a copy, stamped when it happened.
   */
  deleted(): { id: string; name?: string; stamp: string; at: string }[] {
    return this.store
      .historyLatest(this.name)
      .filter((e) => !this.items.has(e.id))
      .map((e) => {
        const last = this.store.readHistory(e.stamp, `${this.name}/${e.id}.json`) as { name?: unknown; title?: unknown; label?: unknown } | undefined;
        // a look's name, a song's title, an intention's label
        const name = typeof last?.name === "string" ? last.name : typeof last?.title === "string" ? last.title : typeof last?.label === "string" && last.label ? last.label : undefined;
        return { ...e, ...(name ? { name } : {}) };
      });
  }

  /** An earlier version as it was stored (not parsed: it may predate today's schema). */
  version(id: string, stamp: string): unknown {
    return this.store.readHistory(stamp, `${this.name}/${id}.json`);
  }

  delete(id: string, verify?: () => void, field?: string): boolean {
    this.store.assertAvailable();
    if (!this.items.has(id)) return false;
    const path = join(this.store.root, this.name, `${id}.json`);
    if (verify || existsSync(path)) {
      verify?.();
      const relative = `${this.name}/${id}.json`;
      const stamp = this.store.backup(relative, path);
      try {
        verify?.();
        rmSync(path);
      } catch (error) {
        if (stamp) this.store.discardBackup(stamp, relative);
        throw error;
      }
    }
    this.items.delete(id);
    this.store.emit({ collection: this.name, id, kind: "delete", ...(field ? { field } : {}) });
    return true;
  }
}

export class FolderStore {
  readonly loadErrors: string[] = [];
  private readonly listeners = new Set<(e: ChangeEvent) => void>();
  private readonly collections = new Map<string, Collection<{ id: string }>>();

  constructor(
    private rootDir: string,
    private backupRoot?: string,
  ) {
    mkdirSync(rootDir, { recursive: true });
  }

  private unavailable?: string;

  quarantine(reason: string): void {
    this.unavailable = reason;
    for (const collection of this.collections.values()) collection.cancelPendingLive();
  }

  get quarantineReason(): string | undefined { return this.unavailable; }

  get quarantined(): boolean { return this.unavailable !== undefined; }

  assertAvailable(): void {
    if (this.unavailable) throw new Error(this.unavailable);
  }

  get root(): string {
    return this.rootDir;
  }

  /** Throws, naming the file, when a folder holds one that would stop its loading. Reads only. */
  assertReadable(root: string): void {
    for (const name of this.collections.keys()) {
      const dir = join(root, name);
      if (!existsSync(dir)) continue;
      for (const file of readdirSync(dir).filter((f) => f.endsWith(".json"))) readJson(join(dir, file), `${name}/${file}`);
    }
  }

  /**
   * Why a file of an open collection would not load (`path` is `<collection>/<file>.json`); files of no collection pass.
   * `fatal`: it would stop the whole folder from loading (a folder where a file is read), not only its own object.
   */
  fileIssue(path: string, value: unknown): { why: string; fatal: boolean } | undefined {
    const [name, file, ...deeper] = path.split("/");
    const collection = file === undefined ? undefined : this.collections.get(name!);
    if (!collection) return undefined;
    if (deeper.length) return file!.endsWith(".json") ? { why: say("dossier à la place d'un fichier", "a folder where a file is expected"), fatal: true } : undefined;
    if (!file!.endsWith(".json")) return undefined;
    const why = collection.fileIssue(value, file!);
    return why === undefined ? undefined : { why, fatal: false };
  }

  /** Points the store at another folder (another show or venue) and reads it; a folder that does not read changes nothing. */
  retarget(root: string, backupRoot?: string): void {
    this.assertAvailable();
    this.assertReadable(root);
    this.flushLive();
    this.rootDir = root;
    this.backupRoot = backupRoot;
    mkdirSync(root, { recursive: true });
    this.reloadAll();
  }

  collection<T extends { id: string }>(name: string, schema: ZodType<T, unknown>): Collection<T> {
    this.assertAvailable();
    const existing = this.collections.get(name);
    if (existing) {
      // one schema per collection name: the same schema object, so its T is the caller's
      if (!existing.hasSchema(schema)) throw new Error(`collection ${name} reopened with another schema than its first one`);
      return existing as Collection<T>;
    }
    const c = new Collection<T>(this, name, schema);
    this.collections.set(name, c);
    return c;
  }

  /** Writes every pending live value (before an archive, at shutdown). */
  flushLive(): void {
    for (const c of this.collections.values()) c.flushLive();
  }

  /** Re-reads every collection from disk and notifies listeners; the load errors are those of this read only. */
  reloadAll(): void {
    this.assertAvailable();
    this.loadErrors.length = 0;
    for (const c of this.collections.values()) c.reload();
    this.emit({ collection: "*", id: "*", kind: "put" });
  }

  readManifest<T>(file: string, schema: ZodType<T, unknown>, fallback: T): T {
    const path = join(this.root, file);
    if (!existsSync(path)) return fallback;
    return schema.parse(JSON.parse(readFileSync(path, "utf8")));
  }

  writeManifest(file: string, value: unknown): void {
    this.assertAvailable();
    const path = join(this.root, file);
    const text = stableStringify(value);
    if (existsSync(path) && readFileSync(path, "utf8") === text) return;
    writeAtomic(path, text);
  }

  onChange(fn: (e: ChangeEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(e: ChangeEvent): void {
    for (const l of this.listeners) l(e);
  }

  /** A committed batch is already visible to all observers. A faulty subscriber cannot veto it. */
  notifyCommittedBatch(): void {
    for (const listener of this.listeners) {
      try { listener({ collection: "*", id: "*", kind: "put" }); }
      catch (error) { console.warn("Committed store notification failed", error); }
    }
  }

  /** The history entries holding a copy of this file, newest first, with when the copy was made. */
  history(relative: string): { stamp: string; at: string }[] {
    const root = this.backupRoot;
    if (!root || !existsSync(root)) return [];
    return readdirSync(root)
      .map((stamp) => ({ stamp, t: historyTime(stamp) }))
      .filter((e): e is { stamp: string; t: number } => e.t !== undefined && existsSync(join(root, e.stamp, relative)))
      .sort((a, b) => b.t - a.t)
      .map((e) => ({ stamp: e.stamp, at: new Date(e.t).toISOString() }));
  }

  /** Every object of a collection folder the history holds a copy of, with its newest copy, newest first. */
  historyLatest(dir: string): { id: string; stamp: string; at: string }[] {
    const root = this.backupRoot;
    if (!root || !existsSync(root)) return [];
    const seen = new Map<string, { id: string; stamp: string; at: string }>();
    const entries = readdirSync(root)
      .map((stamp) => ({ stamp, t: historyTime(stamp) }))
      .filter((e): e is { stamp: string; t: number } => e.t !== undefined)
      .sort((a, b) => b.t - a.t);
    for (const e of entries) {
      const folder = join(root, e.stamp, dir);
      if (!existsSync(folder)) continue;
      for (const file of readdirSync(folder)) {
        const id = file.replace(/\.json$/, "");
        if (file.endsWith(".json") && !seen.has(id)) seen.set(id, { id, stamp: e.stamp, at: new Date(e.t).toISOString() });
      }
    }
    return [...seen.values()];
  }

  /** One copy from the history; undefined when the entry or the file is not there. */
  readHistory(stamp: string, relative: string): unknown {
    const bytes = this.readHistoryBytes(stamp, relative);
    return bytes ? JSON.parse(bytes.toString("utf8")) : undefined;
  }

  /** The original bytes of a saved file (a QXF may use a single-byte encoding). */
  readHistoryBytes(stamp: string, relative: string): Buffer | undefined {
    if (!this.backupRoot || historyTime(stamp) === undefined || !/^[\w-]+$/.test(stamp)) return undefined;
    const file = join(this.backupRoot, stamp, relative);
    return existsSync(file) ? readFileSync(file) : undefined;
  }

  /** Discard just the copy created for a write that never published its target. */
  discardBackup(stamp: string, relative: string): void {
    this.assertAvailable();
    if (this.backupRoot && historyTime(stamp) !== undefined && /^[\w-]+$/.test(stamp)) {
      rmSync(join(this.backupRoot, stamp, relative), { force: true });
    }
  }

  backup(relative: string, path: string, at = new Date(), bytes?: Buffer): string | undefined {
    this.assertAvailable();
    if (!this.backupRoot) return;
    const stamp = `${at.toISOString().replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}`;
    const target = join(this.backupRoot, stamp, relative);
    mkdirSync(join(target, ".."), { recursive: true });
    if (bytes) writeFileSync(target, bytes);
    else copyFileSync(path, target);
    return stamp;
  }
}
