/**
 * `.lightshow` archives (docs/specs/data-cli-sdk.md): a zip of the show folder (and optionally the
 * venue folder) plus a manifest. Never contains machine config or secrets; of data/private, only the
 * intentions and colour presets the show uses, copied as the show's own (`show.extra`, T15, T41).
 * Restoring first backs up the current folders, then writes the archive's files.
 */
import { withDefinitionLocks } from "../venue/definition-lock.js";
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { GoboImageStore } from "../venue/gobo-image-store.js";
import { GOBO_REFERENCE_PREFIX } from "../venue/gobo-reference.js";
import { applyRestoreGobos, checkArchiveGobos, isArchiveGobo, packGobos, planRestoreGobos, type GoboRestoreSummary } from "./archive-gobos.js";
import { say } from "../../../core/lang.js";
import { stableStringify } from "./store.js";
import { intentionTwins, keepMachineTwins, sameIntention, type IntentionTwin, type MachineIntention } from "./archive-intentions.js";
import { applyFixtures, patchModels, planFixtures, summarizeFixtures, usedDefinitions, isPlainQxfName, MAX_DEFINITION_BYTES, type FixturePolicy, type FixtureSummary } from "./archive-fixtures.js";
import { archiveSubLookErrors } from "./archive-sub-looks.js";

export interface ArchiveManifest {
  format: "lightshow";
  version: 1;
  createdAt: string;
  show?: string;
  venue?: string;
  /** Names of the fixture definitions carried under `fixtures/` (absent in older archives). */
  fixtures?: string[];
  /** Packed, content-addressed artwork, each value the full relative QXF/ZIP resource name. */
  gobos?: string[];
  /**
   * Keys of the intentions copied from the packing machine (personal library, private file) under
   * `show/intentions/` (T15): a restore on a machine that has them as they are leaves them there.
   */
  intentions?: string[];
  /**
   * Ids of the colour presets copied from the packing machine's personal library under `show/colours/` (T41): a
   * restore on a machine that has them as they are leaves them there.
   */
  colours?: string[];
}

/** Relative paths ("looks/joie.json") of the files of a folder, sorted; `json` picks JSON or the rest. */
function filesOf(dir: string, json: boolean, base = dir, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) filesOf(full, json, base, out);
    else if (name.endsWith(".json") === json) out.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return out;
}

function walk(dir: string): Record<string, Uint8Array> {
  return Object.fromEntries(filesOf(dir, true).map((rel) => [rel, readFileSync(path.join(dir, rel))]));
}

interface ArchiveParts {
  dataRoot?: string;
  show?: { id: string; dir: string; extra?: Record<string, string> };
  venue?: { id: string; dir: string };
  definitionDirs?: string[];
}

/** The safety backup and the mutation it protects can share a single explicit transaction. */
export function withArchivePacker<T>(definitionDirs: string[], work: (pack: (parts: Omit<ArchiveParts, "definitionDirs">) => Uint8Array) => T): T {
  return withDefinitionLocks(definitionDirs, false, () => work(parts => packUnderLock({ ...parts, definitionDirs })));
}

/**
 * `definitionDirs`: the library folders (the venue's own, then data/fixtures), searched for the
 * definitions the packed venue's patch uses: they go under `fixtures/`, never the whole library.
 * Without a venue there is no patch, so no definitions. Two packs of the same folders differ only
 * by `createdAt` (sorted entries, fixed zip dates). `show.extra`: files added to the show's part
 * (path → text) when its folder has none of that path.
 */
export function packArchive(parts: ArchiveParts): Uint8Array {
  return withArchivePacker(parts.definitionDirs ?? [], pack => pack(parts));
}

function packUnderLock(parts: ArchiveParts): Uint8Array {
  const manifest: ArchiveManifest = { format: "lightshow", version: 1, createdAt: new Date().toISOString(), show: parts.show?.id, venue: parts.venue?.id };
  const files: Record<string, Uint8Array> = {};
  if (parts.show) for (const [p, d] of Object.entries(walk(parts.show.dir))) files[`show/${p}`] = d;
  // files the show uses from elsewhere, packed as its own (the intentions of this machine it names, T15);
  // what the folder holds wins, and the folder itself is never written
  const fromMachine: string[] = [];
  const coloursFromMachine: string[] = [];
  for (const [p, text] of Object.entries(parts.show?.extra ?? {})) {
    if (files[`show/${p}`]) continue;
    files[`show/${p}`] = strToU8(text);
    const key = /^intentions\/(.+)\.json$/.exec(p)?.[1];
    if (key) fromMachine.push(key);
    const colour = /^colours\/(.+)\.json$/.exec(p)?.[1];
    if (colour) coloursFromMachine.push(colour);
  }
  if (fromMachine.length) manifest.intentions = fromMachine.sort();
  if (coloursFromMachine.length) manifest.colours = coloursFromMachine.sort();
  let venueFiles: Record<string, Uint8Array> = {};
  if (parts.venue) {
    venueFiles = walk(parts.venue.dir);
    for (const [p, d] of Object.entries(venueFiles)) files[`venue/${p}`] = d;
  }
  if (parts.venue && parts.definitionDirs) {
    const defs = usedDefinitions(parts.definitionDirs, patchModels(venueFiles));
    for (const [name, bytes] of defs) files[`fixtures/${name}`] = bytes;
    if (defs.length) manifest.fixtures = defs.map(([name]) => name);
    const shared = parts.definitionDirs.find((dir) => path.basename(dir) === "fixtures");
    const dataRoot = parts.dataRoot ?? (shared && path.dirname(shared));
    if (dataRoot && defs.length) {
      const remaining = MAX_ARCHIVE_BYTES - Object.values(files).reduce((sum, bytes) => sum + bytes.length, 0);
      const portable = defs.flatMap(([, bytes]) => bytes.length <= MAX_DEFINITION_BYTES ? [bytes] : []);
      const blobs = packGobos(portable, new GoboImageStore(dataRoot), remaining);
      const names = Object.keys(blobs);
      if (names.length) {
        manifest.gobos = names;
        Object.assign(files, blobs);
      }
    }
  }
  const note = strToU8(JSON.stringify(manifest, null, 2));
  if (Object.values(files).reduce((sum, bytes) => sum + bytes.length, note.length) > MAX_ARCHIVE_BYTES) throw new Error(say("Archive trop grosse.", "Archive too large."));
  return zipSync({ "manifest.json": note, ...files }, { level: 6, mtime: new Date("2026-01-01T00:00:00Z") });
}

export interface ArchiveContent {
  manifest: ArchiveManifest;
  show: Record<string, string>;
  venue: Record<string, string>;
  /** Definitions by file name (`fixtures/<name>.qxf`, not yet checked), as bytes: a Latin-1 file stays one. */
  fixtures: Record<string, Uint8Array>;
  /** Entries under `fixtures/` that are not a plain `<name>.qxf`: ignored, named. */
  rejectedFixtures: string[];
  /** Validated canonical bytes by managed reference; absent in archives predating artwork. */
  gobos?: Record<string, Uint8Array>;
  /** Definitions too big to read (MAX_DEFINITION_BYTES): not decompressed, named. */
  invalidFixtures: { file: string; error: string }[];
}

/** Largest an archive may grow to once decompressed (a show is a few MB): beyond, it is refused unread. */
export const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;

/** An entry name that could write outside its folder: a `..` segment (either separator) or an absolute path. */
const forbiddenEntry = (name: string) => name.split(/[\\/]/).includes("..") || path.isAbsolute(name) || /^[A-Za-z]:/.test(name);

/**
 * Reads an archive. Sizes are checked from the zip directory before anything is decompressed (a
 * small zip can inflate to gigabytes): over MAX_ARCHIVE_BYTES in all, the archive is refused; a
 * definition over MAX_DEFINITION_BYTES is skipped and named. Only the entries a restore uses are
 * decompressed. A forbidden path or a name given twice refuses the archive.
 */
/** The library's own zip failures (« invalid zip data ») say in the interface's language that the file is no archive. */
function unzipped<T>(read: () => T): T {
  try {
    return read();
  } catch (err) {
    if (typeof (err as { code?: unknown }).code === "number") throw new Error(say("ce fichier n'est pas une archive .lightshow (zip) lisible", "this file is not a readable .lightshow archive (zip)"));
    throw err;
  }
}

export function readArchive(bytes: Uint8Array): ArchiveContent {
  const show: Record<string, string> = {};
  const venue: Record<string, string> = {};
  const fixtures: Record<string, Uint8Array> = {};
  const gobos: Record<string, Uint8Array> = {};
  const rejectedFixtures: string[] = [];
  const invalidFixtures: { file: string; error: string }[] = [];
  const seen = new Set<string>();
  let total = 0;
  const entries = unzipped(() => unzipSync(bytes, {
    filter: (f) => {
      const name = f.name;
      if (forbiddenEntry(name)) throw new Error(say(`chemin interdit dans l'archive : ${name}`, `forbidden path in the archive: ${name}`));
      if (seen.has(name)) throw new Error(say(`entrée en double dans l'archive : ${name}`, `duplicate entry in the archive: ${name}`));
      seen.add(name);
      if (name.endsWith("/")) return false;
      if (name.startsWith("fixtures/")) {
        if (!isPlainQxfName(name.slice(9))) {
          rejectedFixtures.push(name);
          return false;
        }
        if (f.originalSize > MAX_DEFINITION_BYTES) {
          invalidFixtures.push({ file: name.slice(9), error: say(`trop gros (${f.originalSize} octets)`, `too big (${f.originalSize} bytes)`) });
          return false;
        }
      } else if (!(isArchiveGobo(name, f.originalSize) || name === "manifest.json" || ((name.startsWith("show/") || name.startsWith("venue/")) && name.endsWith(".json")))) return false;
      total += f.originalSize;
      if (total > MAX_ARCHIVE_BYTES) throw new Error(say("archive trop grosse une fois décompressée", "archive too big once decompressed"));
      return true;
    },
  }));
  const raw = entries["manifest.json"];
  if (!raw) throw new Error(say("archive .lightshow invalide : manifest.json absent", "invalid .lightshow archive: manifest.json missing"));
  let manifest: ArchiveManifest;
  try {
    manifest = JSON.parse(strFromU8(raw)) as ArchiveManifest;
  } catch {
    throw new Error(say("archive .lightshow invalide : manifest.json illisible", "invalid .lightshow archive: manifest.json unreadable"));
  }
  if (manifest.format !== "lightshow") throw new Error(say("ce fichier n'est pas une archive .lightshow", "this file is not a .lightshow archive"));
  for (const [name, data] of Object.entries(entries)) {
    if (name.startsWith("fixtures/")) fixtures[name.slice(9)] = data; // bytes: read as the library reads them, written as they are
    else if (name.startsWith(GOBO_REFERENCE_PREFIX)) gobos[name] = data;
    else if (name.startsWith("show/")) show[name.slice(5)] = strFromU8(data);
    else if (name.startsWith("venue/")) venue[name.slice(6)] = strFromU8(data);
  }
  for (const text of [...Object.values(show), ...Object.values(venue)]) JSON.parse(text); // every file must be valid JSON
  const subLookErrors = archiveSubLookErrors(Object.entries(show));
  if (subLookErrors.length) throw new Error(subLookErrors.join("\n"));
  checkArchiveGobos(manifest.gobos, gobos, Object.values(fixtures));
  return { manifest, show, venue, fixtures, rejectedFixtures, invalidFixtures, ...(Object.keys(gobos).length ? { gobos } : {}) };
}

export interface FolderDiff {
  added: string[];
  removed: string[];
  changed: string[];
  unchanged: number;
}

/** Stable form of a JSON text: key order and layout do not count as a change. */
function canonical(text: string): string {
  const sort = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(sort) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, sort((v as Record<string, unknown>)[k])])) : v;
  try {
    return JSON.stringify(sort(JSON.parse(text)));
  } catch {
    return text;
  }
}

/** What restoring `files` into `dir` would change (paths like "looks/joie.json"). Reads only. */
export function diffFolder(dir: string, files: Record<string, string>): FolderDiff {
  const current = Object.fromEntries(Object.entries(walk(dir)).map(([p, d]) => [p, strFromU8(d)]));
  const diff: FolderDiff = { added: [], removed: [], changed: [], unchanged: 0 };
  for (const [p, text] of Object.entries(files)) {
    if (!(p in current)) diff.added.push(p);
    else if (canonical(current[p]!) !== canonical(text)) diff.changed.push(p);
    else diff.unchanged += 1;
  }
  for (const p of Object.keys(current)) if (!(p in files)) diff.removed.push(p);
  for (const list of [diff.added, diff.removed, diff.changed]) list.sort();
  return diff;
}

/**
 * Replaces a folder's JSON content with the archive's, after copying the current one to
 * `backupDir`. The archive carries JSON only: the folder's other files (a venue's own .qxf
 * definitions in `fixture-definitions/`) are not its to remove and are put back.
 */
export function restoreFolder(dir: string, files: Record<string, string>, backupDir: string, backedUp?: (existed: boolean) => void): void {
  const kept = filesOf(dir, false);
  const existed = existsSync(dir);
  if (existed) {
    mkdirSync(path.dirname(backupDir), { recursive: true });
    cpSync(dir, backupDir, { recursive: true });
  }
  backedUp?.(existed); // the copy is whole: from here a failure can be undone from it
  if (existed) rmSync(dir, { recursive: true, force: true });
  for (const [rel, text] of Object.entries(files)) {
    const target = path.join(dir, rel);
    if (!target.startsWith(path.resolve(dir) + path.sep)) throw new Error(say(`chemin interdit : ${rel}`, `forbidden path: ${rel}`));
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text, "utf8");
  }
  for (const rel of kept) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    copyFileSync(path.join(backupDir, rel), path.join(dir, rel));
  }
}

/** A new folder for a restore's copies, `backups/restore-<date>` (never one already there). */
export function restoreBackupDir(dataRoot: string, now = new Date()): string {
  const base = path.join(dataRoot, "backups", "restore-" + now.toISOString().replace(/[:.]/g, "-"));
  let dir = base;
  for (let i = 2; existsSync(dir); i++) dir = `${base}-${i}`;
  return dir;
}

/**
 * After a restore into the open show's folder: its show.json names the venue it was packed with,
 * which may be another one since (show.venue.set / detach) — or, in a hand-made archive, no id at
 * all. The venue in place is the one restored into and kept loaded: show.json is made to say so.
 * Returns the venue the archive named when it differed. An unreadable show.json is left alone.
 */
export function pinShowVenue(showDir: string, venue: string): string | undefined {
  const file = path.join(showDir, "show.json");
  let settings: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
      settings = parsed as Record<string, unknown>;
    } catch {
      return undefined;
    }
  }
  if (settings.venue === venue) return undefined;
  mkdirSync(showDir, { recursive: true });
  writeFileSync(file, stableStringify({ ...settings, venue }));
  return typeof settings.venue === "string" ? settings.venue : "default";
}

/** The intentions the packing machine copied into the show part (manifest `intentions`); a hand-made or damaged manifest: only its strings count. */
export const listedIntentions = (manifest: ArchiveManifest): string[] => (Array.isArray(manifest.intentions) ? manifest.intentions.filter((k): k is string => typeof k === "string") : []);

/** The folders a restore reads and writes. */
export interface RestoreTargets {
  /** Installation artwork storage. Older callers use the parent of the shared fixtures folder. */
  dataRoot?: string;
  showDir: string;
  venueDir: string;
  /** Id of the venue in place (the restored show stays on it). */
  venueId: string;
  /** Library folders in resolution order, and the one new definitions are written to. */
  definitionDirs: string[];
  fixturesDir: string;
  /** The JSON this machine would pack for an intention of its own (personal library, private file), if it has it (T15). */
  machineIntention?: (key: string) => string | undefined;
  /** The visible intentions of this machine (shipped, private file, personal library): what a twin is compared with (T15b). */
  machineIntentions?: () => MachineIntention[];
  /** The JSON this machine would pack for a colour preset of its personal library, if it has it (T41). */
  machineColour?: (id: string) => string | undefined;
  /**
   * Why this machine would not load a file of the archive (its schema, its id); undefined when it would.
   * `fatal`: restoring it would leave the show or venue unable to load at all.
   */
  fileIssue?: (part: "show" | "venue", path: string, value: unknown) => { why: string; fatal: boolean } | undefined;
}

/**
 * Checked before anything is touched. Refuses an archive that could not be written or would not open. An object
 * alone that would not load does not refuse it (this server packs such files as they are on disk, and must be able
 * to restore its own backups): it is written back as it was, not loaded, and returned here to be said.
 */
function checkArchiveContent(content: ArchiveContent, t: RestoreTargets): string[] {
  const fatal: string[] = [];
  const notLoaded: string[] = [];
  for (const part of ["show", "venue"] as const) {
    const files = content[part];
    for (const [rel, text] of Object.entries(files)) {
      const names = rel.split("/");
      const inside = names.some((_, i) => i > 0 && Object.hasOwn(files, names.slice(0, i).join("/")));
      const wrong = inside ? { why: say("à la fois un fichier et un dossier", "both a file and a folder"), fatal: true } : t.fileIssue?.(part, rel, JSON.parse(text));
      if (wrong) (wrong.fatal ? fatal : notLoaded).push(`${part}/${rel} : ${wrong.why}`);
    }
  }
  if (!fatal.length) return notLoaded;
  const shown = fatal.slice(0, 5).join(" ; ") + (fatal.length > 5 ? ` (+${fatal.length - 5})` : "");
  throw new Error(say(`archive refusée, rien n'est restauré : ${shown}`, `archive refused, nothing is restored: ${shown}`));
}

/** The colour presets the packing machine copied into the show part (manifest `colours`, T41); only its strings count. */
export const listedColours = (manifest: ArchiveManifest): string[] => (Array.isArray(manifest.colours) ? manifest.colours.filter((k): k is string => typeof k === "string") : []);

/**
 * The show part of an archive without the intentions the packing machine copied in (manifest
 * `intentions`) that this machine has as they are: they stay in its library, not copied into the show
 * (decision of 2026-11-11). Another machine, or one whose version differs, gets them as the show's.
 */
export function showToRestore(content: ArchiveContent, t: RestoreTargets): { show: Record<string, string>; known: { id: string; label: string }[]; coloursKnown: { id: string; name: string }[] } {
  const show = { ...content.show };
  const known: { id: string; label: string }[] = [];
  // the colour presets of this machine's personal library the archive carries as they are stay there (T41)
  const coloursKnown: { id: string; name: string }[] = [];
  for (const id of listedColours(content.manifest)) {
    const path_ = `colours/${id}.json`;
    const ours = t.machineColour?.(id);
    const text = show[path_];
    if (text === undefined || ours === undefined || canonical(ours) !== canonical(text)) continue;
    delete show[path_];
    const name = (JSON.parse(text) as { name?: unknown }).name;
    coloursKnown.push({ id, name: typeof name === "string" && name ? name : id });
  }
  const listed = listedIntentions(content.manifest);
  for (const key of listed) {
    const path_ = `intentions/${key}.json`;
    const ours = t.machineIntention?.(key);
    const text = show[path_];
    if (text !== undefined && ours !== undefined && sameIntention(ours, text)) {
      delete show[path_];
      const label = (JSON.parse(text) as { label?: unknown }).label;
      known.push({ id: key, label: typeof label === "string" && label ? label : key });
    }
  }
  return { show, known, coloursKnown };
}

export interface RestorePreview {
  dryRun: true;
  manifest: ArchiveManifest;
  show: FolderDiff | null;
  venue: FolderDiff | null;
  fixtures: FixtureSummary;
  gobos?: GoboRestoreSummary;
  /**
   * The show's intentions (T15), counted apart: a restore replaces them like every collection of the
   * show, so an archive without any removes the show's own. Null when the show is left untouched.
   */
  intentions: CollectionCount | null;
  /** Intentions of the packing machine this one has as they are: left in its library, not copied into the show. */
  intentionsKnown: { id: string; label: string }[];
  /**
   * Intentions the archive brings whose label one of this machine's has under another id (T15b: two
   * machines made « the same » apart): restored, they are a second intention of that label, unless the
   * restore keeps this machine's (`keepMachine`).
   */
  intentionTwins: IntentionTwin[];
  /** Colour presets of the packing machine this one has as they are in its personal library: left there, not copied into the show (T41). */
  coloursKnown: { id: string; name: string }[];
  /** Files restored as they are but that would not be loaded (schema, id), each with why. */
  notLoaded?: string[];
}

export interface CollectionCount {
  added: number;
  changed: number;
  removed: number;
}

/** How many objects of one collection of a folder (`<name>/…json`) a restore adds, changes and removes. */
export function countCollection(diff: FolderDiff, name: string): CollectionCount {
  const of = (paths: string[]) => paths.filter((p) => p.startsWith(`${name}/`)).length;
  return { added: of(diff.added), changed: of(diff.changed), removed: of(diff.removed) };
}

/**
 * A show.json the archive lacks is not removed by a restore: pinShowVenue writes it again, with the
 * venue in place only (the show's name and settings back to their defaults). So it is unchanged when
 * the current one is just that, changed otherwise — never « removed » (restoring the same archive twice
 * announced « -1 show.json »), and never silent about settings it loses.
 */
function withPinnedSettings(diff: FolderDiff, files: Record<string, string>, t: RestoreTargets): FolderDiff {
  if ("show.json" in files || !diff.removed.includes("show.json")) return diff;
  const removed = diff.removed.filter((p) => p !== "show.json");
  const same = canonical(readFileSync(path.join(t.showDir, "show.json"), "utf8")) === canonical(stableStringify({ venue: t.venueId }));
  return same ? { ...diff, removed, unchanged: diff.unchanged + 1 } : { ...diff, removed, changed: [...diff.changed, "show.json"].sort() };
}

/** What restoring would change, definitions included. Writes nothing. The one function behind HTTP, commands, CLI and SDK previews. */
export function previewRestore(content: ArchiveContent, t: RestoreTargets, policy: FixturePolicy = "missing"): RestorePreview {
  const notLoaded = checkArchiveContent(content, t);
  const plan = planFixtures(content.fixtures, content.rejectedFixtures, t.definitionDirs, t.fixturesDir, content.invalidFixtures);
  const store = new GoboImageStore(t.dataRoot ?? path.dirname(t.fixturesDir));
  const gobos = planRestoreGobos(plan, policy, content.gobos ?? {}, store);
  const { show: files, known, coloursKnown } = showToRestore(content, t);
  const show = Object.keys(content.show).length ? withPinnedSettings(diffFolder(t.showDir, files), files, t) : null;
  return {
    dryRun: true,
    manifest: content.manifest,
    show,
    venue: Object.keys(content.venue).length ? diffFolder(t.venueDir, content.venue) : null,
    fixtures: summarizeFixtures(plan, policy),
    ...(gobos ? { gobos } : {}),
    intentions: show && countCollection(show, "intentions"),
    intentionsKnown: known,
    intentionTwins: intentionTwins(files, t.machineIntentions?.() ?? [], listedIntentions(content.manifest)),
    coloursKnown,
    ...(notLoaded.length ? { notLoaded } : {}),
  };
}

export interface RestoreResult {
  files: { show: number; venue: number };
  fixtures: FixtureSummary;
  gobos?: GoboRestoreSummary;
  /** Folder (under backups) holding the copies of what was replaced. */
  backup: string;
  /** Files restored as they are but not loaded (schema, id), each with why. */
  notLoaded?: string[];
}

/**
 * Restores an archive: the definitions are checked first (an invalid one is reported and skipped,
 * never fatal), then the show and venue folders are replaced after a copy to `backups`, then the
 * definitions the policy allows are written (a replaced one is copied to `backups/fixtures` first).
 * The caller reloads the venue afterwards (its library re-reads changed .qxf files by itself).
 */
export function applyRestore(content: ArchiveContent, t: RestoreTargets, policy: FixturePolicy, backups: string, keepMachine: readonly string[] = [], runtime?: { beforeWrite(): void; reload(): void }): RestoreResult {
  // Acquire before restoring any show/venue object: a busy definition writer must leave the whole archive untouched.
  return withDefinitionLocks(t.definitionDirs.concat(t.fixturesDir), false, () => {
    const notLoaded = checkArchiveContent(content, t);
    const plan = planFixtures(content.fixtures, content.rejectedFixtures, t.definitionDirs, t.fixturesDir, content.invalidFixtures);
    const blobs = content.gobos ?? {};
    checkArchiveGobos(content.manifest.gobos, blobs, Object.values(content.fixtures));
    const store = new GoboImageStore(t.dataRoot ?? path.dirname(t.fixturesDir));
    const gobos = planRestoreGobos(plan, policy, blobs, store);
    applyRestoreGobos(gobos, blobs, store);
    runtime?.beforeWrite();
    // all or nothing: the folders already replaced are put back from their copies when a later write fails
    const replaced: { dir: string; copy: string; existed: boolean }[] = [];
    const replace = (dir: string, files: Record<string, string>, copy: string) => restoreFolder(dir, files, copy, (existed) => replaced.push({ dir, copy, existed }));
    try {
      if (Object.keys(content.show).length) {
        const { show } = showToRestore(content, t);
        // a twin of one of this machine's (T15b): the archive's copy, unless this machine's is kept
        const files = keepMachine.length ? keepMachineTwins(show, intentionTwins(show, t.machineIntentions?.() ?? [], listedIntentions(content.manifest)), keepMachine) : show;
        replace(t.showDir, files, path.join(backups, "show"));
        pinShowVenue(t.showDir, t.venueId); // the show stays on the venue it was restored with
      }
      // the venue's own definitions (fixture-definitions/) are not JSON: restoreFolder keeps them
      if (Object.keys(content.venue).length) replace(t.venueDir, content.venue, path.join(backups, "venue"));
      const fixtures = applyFixtures(plan, policy, backups);
      return { files: { show: Object.keys(content.show).length, venue: Object.keys(content.venue).length }, fixtures, ...(gobos ? { gobos } : {}), backup: path.basename(backups), ...(notLoaded.length ? { notLoaded } : {}) };
    } catch (error) {
      for (const { dir, copy, existed } of replaced) {
        rmSync(dir, { recursive: true, force: true });
        if (existed) cpSync(copy, dir, { recursive: true });
      }
      throw error;
    } finally { runtime?.reload(); }
  });
}
