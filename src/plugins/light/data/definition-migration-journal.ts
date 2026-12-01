/** Process-crash recovery for a multi-file definition edit. A definition commits by atomically publishing its
 * journal in the venue history. Track-only V1 batches still commit by unlinking the journal. Startup recovers under the data-root lease. */
import { createHash, randomUUID } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { say } from "../../../core/lang.js";
import { withDefinitionLocks } from "../venue/definition-lock.js";
import { parseLibraryId, writeWhole } from "../venue/library.js";
import { settingsOn } from "./show-folders.js";
import { ID_RE } from "./store.js";

const journalName = ".definition-migration.pending.json";
export const MAX_MIGRATION_BYTES = 64 * 1024 * 1024;
export const MAX_MIGRATION_MEMBERS = 8192;
const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
type JournalKind = "definition" | "fixture-tracks";
const legacyJournalSchema = z.object({ version: z.literal(1), kind: z.literal("fixture-tracks").optional(), members: z.array(z.object({
  file: z.string(), before: z.base64(), beforeHash: sha256, afterHash: sha256,
}).strict()).min(1).max(MAX_MIGRATION_MEMBERS) }).strict();

const stampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9-]{36}-migration$/;
const v2 = z.object({
  version: z.literal(2), stamp: z.string().regex(stampPattern),
  members: z.array(z.object({ file: z.string(), before: z.base64(), after: z.base64(), beforeHash: sha256, afterHash: sha256 }).strict()).min(1).max(MAX_MIGRATION_MEMBERS),
}).strict();
const bindingSchema = z.object({ fixture: z.string().regex(ID_RE), before: sha256, after: sha256 }).strict();
export type MigrationBinding = z.infer<typeof bindingSchema>;
const bindingList = z.array(bindingSchema).min(1);
// `venue` names the venue whose shows and patch a shared library definition (`fixtures/<file>.qxf`) migrates.
const v3 = v2.extend({ version: z.literal(3), venue: z.string().regex(ID_RE).optional(), members: z.array(z.object({
  file: z.string(), before: z.base64().nullable(), after: z.base64().nullable(),
  beforeHash: sha256.nullable(), afterHash: sha256.nullable(), mode: z.number().int().min(0).max(0o777).optional(), exact: z.literal(true).optional(),
  bindings: bindingList.optional(),
}).strict()).min(1).max(MAX_MIGRATION_MEMBERS) });
const receiptSchema = z.discriminatedUnion("version", [v2, v3]);
const journalSchema = z.discriminatedUnion("version", [legacyJournalSchema, v2, v3]);
// Both images can occupy 64 MiB before base64 encoding. Bound paths and the JSON envelope too.
const maxEnvelopeBytes = Math.ceil(MAX_MIGRATION_BYTES * 4 / 3) + MAX_MIGRATION_MEMBERS * 1024;
type Receipt = z.infer<typeof receiptSchema>;
const sharedVenueOf = (record: z.infer<typeof journalSchema>): string | undefined => record.version === 3 ? record.venue : undefined;

export const migrationHistoryFile = (definitionName: string): string => "definition-migrations/" + hash(Buffer.from(definitionName)) + ".json";
/** The common history of the shared library, for every venue (decision of 2026-12-01): its versions and receipts. */
export const sharedHistoryRoot = (root: string): string => path.join(root, "backups", "shared-definitions");
/** The journal path of a definition file relative to the data root. */
export const definitionMemberFile = (folder: "venue" | "shared", venue: string, file: string): string =>
  folder === "shared" ? "fixtures/" + file : "venues/" + venue + "/fixture-definitions/" + file;

export interface MigrationFile<Image extends Buffer | null = Buffer | null> { file: string; before: Image; after: Image; mode?: number; exact?: true; bindings?: MigrationBinding[] }
const imageHash = (image: Buffer | null) => image === null ? null : hash(image);
const imageSize = (image: Buffer | null) => image?.length ?? 0;

/** Only a fader may be created/deleted. Its ordinary permission bits travel with the bytes. */
function checkImages(member: MigrationFile): void {
  const collection = checkedParts(member.file)[2];
  if (member.exact && !["faders", "looks", "canvases"].includes(collection)) throw new Error("Invalid exact reference member: " + member.file);
  if (member.exact && !member.bindings?.length ||
      member.bindings && (!member.exact || new Set(member.bindings.map(binding => binding.fixture)).size !== member.bindings.length)) {
    throw new Error("Invalid migration fixture bindings: " + member.file);
  }
  const absent = member.before === null || member.after === null;
  if (absent && (member.before === member.after || !member.exact || member.mode === undefined ||
      !Number.isInteger(member.mode) || member.mode < 0 || member.mode > 0o777 || collection !== "faders") ||
      !absent && member.mode !== undefined) throw new Error("Invalid absent migration image: " + member.file);
}

const qxfLeaf = (leaf: string | undefined): leaf is string => Boolean(leaf?.endsWith(".qxf") && !(process.platform === "win32" && leaf.includes(":")) &&
  parseLibraryId("venue/" + leaf).file === leaf);

/** Only existing regular entity/definition files directly under their expected collections. A shared
 * library definition (`fixtures/<file>.qxf`) reads as scope `fixtures` without an owner. */
function checkedParts(file: string): [string, string, string, string] {
  const [scope, id, collection, leaf, ...more] = file.split("/");
  if (scope === "fixtures" && collection === undefined && qxfLeaf(id) && !file.includes("\\")) return ["fixtures", "", "fixture-definitions", id];
  const json = leaf?.endsWith(".json") && ID_RE.test(leaf.slice(0, -5));
  const qxf = qxfLeaf(leaf);
  const allowed = scope === "venues" && (collection === "fixture-definitions" ? qxf : json && ["fixtures", "canvases", "models"].includes(collection))
    || scope === "shows" && json && ["looks", "faders"].includes(collection);
  if (!allowed || !id || !ID_RE.test(id) || more.length || file.includes("\\")) throw new Error("Invalid definition migration path: " + file);
  return [scope, id, collection, leaf];
}

export function migrationFilePath(root: string, file: string, allowAbsent = false): string {
  const checked = checkedParts(file);
  const parts = checked[0] === "fixtures" ? ["fixtures", checked[3]] : checked;
  let full = root;
  for (const [i, part] of parts.entries()) {
    full = path.join(full, part);
    const stat = lstatSync(full, { throwIfNoEntry: false });
    if (!stat) {
      if (allowAbsent && i === parts.length - 1) continue;
      throw new Error("Missing definition migration member: " + file);
    }
    if (i === parts.length - 1 ? !stat.isFile() : !stat.isDirectory()) throw new Error("Unexpected definition migration member: " + file);
  }
  return full;
}

export function readMigrationFile(root: string, file: string): Buffer {
  const full = migrationFilePath(root, file);
  if (lstatSync(full).size > MAX_MIGRATION_BYTES) throw new Error("Definition migration member exceeds recovery limit: " + file);
  return readFileSync(full);
}

export function readMigrationImage(root: string, file: string): Buffer | null {
  const target = migrationFilePath(root, file, true);
  return lstatSync(target, { throwIfNoEntry: false }) ? readMigrationFile(root, file) : null;
}

function matchesImage(root: string, file: string, digest: string | null, mode?: number): boolean {
  const bytes = readMigrationImage(root, file);
  return imageHash(bytes) === digest && (bytes === null || mode === undefined || (lstatSync(path.join(root, file)).mode & 0o777) === mode);
}

function writeImage(root: string, file: string, next: Buffer | null, expected: string | null, mode: number | undefined,
  check: () => void, write: typeof writeWhole): void {
  const target = migrationFilePath(root, file, expected === null);
  const permissions = mode ?? (lstatSync(target).mode & 0o777);
  const verify = () => {
    check();
    if (!matchesImage(root, file, expected, permissions)) throw new Error("Definition migration member changed: " + file);
  };
  if (next === null) {
    verify();
    rmSync(target);
  } else write(target, next, expected === null, verify, permissions);
}

/** The venue of a definition batch: its private definition's, or the one named for a shared file. */
function checkMemberSet(members: readonly { file: string }[], kind: JournalKind, sharedVenue?: string): string | undefined {
  const names = members.map(member => member.file);
  const invalid = () => new Error("Invalid definition migration member set");
  if (!names.length || names.length > MAX_MIGRATION_MEMBERS || new Set(names).size !== names.length) throw invalid();
  if (kind === "fixture-tracks") {
    const trackVenue = names[0]!.split("/")[1];
    if (names.some(name => {
      const [scope, id, collection] = name.split("/");
      return scope !== "venues" || id !== trackVenue || collection !== "fixtures";
    })) throw invalid();
    if (sharedVenue !== undefined) throw invalid();
    return undefined;
  }
  const definitions = names.filter(file => checkedParts(file)[2] === "fixture-definitions");
  const [definitionScope, owner] = definitions.length === 1 ? checkedParts(definitions[0]!) : [];
  const venue = ownerVenue(definitionScope, owner, sharedVenue);
  // A shared file also carries the corrections other venues keep for it (models and fixtures), never their shows.
  const elsewhere = (file: string) => definitionScope === "fixtures" && ["models", "fixtures"].includes(checkedParts(file)[2]);
  if (!venue || names.some(file => file.startsWith("venues/") && file.split("/")[1] !== venue && !elsewhere(file))) throw invalid();
  return venue;
}

/** A private definition names its venue; a shared one needs the venue given alongside, and only it. */
function ownerVenue(scope: string | undefined, owner: string | undefined, sharedVenue: string | undefined): string | undefined {
  if (scope === "fixtures") return sharedVenue !== undefined && ID_RE.test(sharedVenue) ? sharedVenue : undefined;
  return scope === "venues" && sharedVenue === undefined ? owner : undefined;
}

function definitionMember(members: readonly { file: string }[], sharedVenue?: string): string {
  checkMemberSet(members, "definition", sharedVenue);
  return members.find(member => checkedParts(member.file)[2] === "fixture-definitions")!.file;
}

function receiptPath(root: string, stamp: string, definition: string, sharedVenue?: string, create = false): string {
  if (!stampPattern.test(stamp)) throw new Error("Invalid migration history stamp");
  const [scope, owner, collection, name] = checkedParts(definition);
  const venue = ownerVenue(scope, owner, sharedVenue);
  if (collection !== "fixture-definitions" || !venue) throw new Error("Invalid migration history definition");
  const relative = migrationHistoryFile(name);
  let folder = root;
  const parts = scope === "fixtures" ? ["backups", "shared-definitions", stamp, path.dirname(relative)] : ["backups", "venues", venue, stamp, path.dirname(relative)];
  for (const part of parts) {
    folder = path.join(folder, part);
    if (create) mkdirSync(folder, { recursive: true, mode: 0o700 });
    const stat = lstatSync(folder, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error("Invalid migration history directory: " + folder);
  }
  return path.join(folder, path.basename(relative));
}

function readEnvelope(file: string): Buffer | undefined {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile() || stat.size > maxEnvelopeBytes) throw new Error("Invalid definition migration record");
  return readFileSync(file);
}

function decodeReceipt(receipt: Receipt): Map<string, MigrationFile> {
  checkMemberSet(receipt.members, "definition", sharedVenueOf(receipt));
  let size = 0;
  const files = new Map<string, MigrationFile>();
  for (const member of receipt.members) {
    checkedParts(member.file);
    const before = member.before === null ? null : Buffer.from(member.before, "base64");
    const after = member.after === null ? null : Buffer.from(member.after, "base64");
    size += imageSize(before) + imageSize(after);
    if (size > MAX_MIGRATION_BYTES || imageHash(before) !== member.beforeHash || imageHash(after) !== member.afterHash) {
      throw new Error("Damaged definition migration record: " + member.file);
    }
    const decoded = { file: member.file, before, after, ...("mode" in member && { mode: member.mode }), ...("exact" in member && { exact: member.exact }),
      ...("bindings" in member && { bindings: member.bindings }) };
    checkImages(decoded);
    files.set(member.file, decoded);
  }
  return files;
}

export interface MigrationHistory {
  files: ReadonlyMap<string, MigrationFile>;
  revision: string;
  /** A shared definition's receipt: the venue it migrated. */
  venue?: string;
  isCurrent(): boolean;
}

export const isMigrationStamp = (stamp: string): boolean => stampPattern.test(stamp);

/** A receipt of the definition's own history. A shared file's receipts are common to every venue; `venue` names
 * the venue whose patch and shows it migrated. */
export function readMigrationHistory(root: string, stamp: string, definition: string): MigrationHistory | undefined {
  if (!stampPattern.test(stamp)) return undefined;
  const shared = checkedParts(definition)[0] === "fixtures";
  // The path of a common receipt needs no venue: any valid id stands in until the record names its own.
  const bytes = readEnvelope(receiptPath(root, stamp, definition, shared ? "x" : undefined));
  if (!bytes) return undefined;
  const record = receiptSchema.parse(JSON.parse(bytes.toString("utf8")));
  const venue = sharedVenueOf(record);
  if (record.stamp !== stamp || (venue !== undefined) !== shared || definitionMember(record.members, venue) !== definition) {
    throw new Error("Mismatched definition migration history");
  }
  const revision = hash(bytes);
  return { files: decodeReceipt(record), revision, ...(venue !== undefined && { venue }), isCurrent() {
    const current = readEnvelope(receiptPath(root, stamp, definition, venue));
    return current !== undefined && hash(current) === revision;
  } };
}

// A second directory entry keeps the prepared journal recoverable if the public pending name
// disappears. Its content hash also identifies in-place damage after a process restart.
const anchorPattern = /^\.definition-migration-([0-9a-f]{64})\.prepared$/;
const anchorName = (bytes: Buffer) => ".definition-migration-" + hash(bytes) + ".prepared";

function preparedAnchor(root: string): string | undefined {
  if (!lstatSync(root, { throwIfNoEntry: false })) return undefined;
  const names = readdirSync(root).filter(name => anchorPattern.test(name));
  if (names.length > 1) throw new Error("Conflicting prepared definition migrations");
  return names[0];
}

function removeOwned(file: string, bytes: Buffer): void {
  const current = readEnvelope(file);
  if (!current) return;
  if (!current.equals(bytes)) throw new Error("Definition migration journal changed: " + path.basename(file));
  rmSync(file);
}

function checkShowMembership(root: string, venue: string, id: string): void {
  const manifest = path.join(root, "shows", id, "show.json");
  const stat = lstatSync(manifest, { throwIfNoEntry: false });
  if ((stat && !stat.isFile()) || settingsOn(root, id).venue !== venue) {
    throw new Error("Definition migration show changed venue: " + id);
  }
}

function checkMigrationShows(root: string, members: readonly { file: string }[], kind: JournalKind, sharedVenue?: string): string | undefined {
  if (kind === "fixture-tracks") return undefined;
  const venue = checkMemberSet(members, kind, sharedVenue)!;
  const shows = new Set<string>();
  for (const { file } of members) {
    const [scope, id] = checkedParts(file);
    if (scope === "shows") shows.add(id);
  }
  for (const id of shows) checkShowMembership(root, venue, id);
  return venue;
}

/** Check every precondition first, including duplicate paths and the total recovery size. */
function startMigrationJournal(root: string, files: readonly MigrationFile[], kind: JournalKind, at = new Date(), sharedVenue?: string) {
  const venue = checkMigrationShows(root, files, kind, sharedVenue);
  if (kind === "fixture-tracks") checkMemberSet(files, kind, sharedVenue);
  if (preparedAnchor(root)) throw new Error("A prepared definition migration needs recovery");
  if (files.reduce((size, f) => size + imageSize(f.before) + imageSize(f.after), 0) > MAX_MIGRATION_BYTES) throw new Error("Definition migration exceeds recovery limit");
  const stamp = kind === "definition" ? at.toISOString().replace(/[:.]/g, "-") + "-" + randomUUID() + "-migration" : undefined;
  const receipt = stamp && receiptPath(root, stamp, definitionMember(files, sharedVenue), sharedVenue);
  if (receipt && lstatSync(receipt, { throwIfNoEntry: false })) throw new Error("Definition migration history already exists");
  const extended = sharedVenue !== undefined || files.some(f => f.exact || f.before === null || f.after === null);
  if (extended && !stamp) throw new Error("Unsupported track migration images");
  const members = files.map(member => {
    checkImages(member);
    const { file, before, after, exact, mode, bindings } = member;
    if (bindings) bindingList.parse(bindings);
    if (!matchesImage(root, file, imageHash(before), mode)) throw new Error("Definition migration member changed: " + file);
    return { file, before: before?.toString("base64") ?? null, beforeHash: imageHash(before), afterHash: imageHash(after),
      ...(stamp && { after: after?.toString("base64") ?? null }), ...(exact && { exact }), ...(bindings && { bindings }), ...(mode !== undefined && { mode }) };
  });
  const bytes = Buffer.from(JSON.stringify(stamp ? { version: extended ? 3 : 2, stamp, ...(sharedVenue !== undefined && { venue: sharedVenue }), members } : { version: 1, kind, members }));
  if (bytes.length > (stamp ? maxEnvelopeBytes : MAX_MIGRATION_BYTES)) throw new Error("Definition migration journal exceeds recovery limit");
  const pending = path.join(root, journalName);
  const anchor = path.join(root, anchorName(bytes));
  const temporary = pending + "." + randomUUID();
  try {
    writeFileSync(temporary, bytes, { flag: "wx", mode: 0o600, flush: true });
    linkSync(temporary, pending); // never replace an unresolved earlier migration
    try { linkSync(temporary, anchor); }
    catch (error) { removeOwned(pending, bytes); throw error; }
  } finally { rmSync(temporary, { force: true }); }
  return {
    checkMember(file: string) {
      const [scope, show] = checkedParts(file);
      if (venue && scope === "shows") checkShowMembership(root, venue, show);
    },
    commit(this: void) {
      checkMigrationShows(root, files, kind, sharedVenue);
      const assertPending = () => {
        if (!readEnvelope(pending)?.equals(bytes)) throw new Error("Definition migration journal changed before commit");
      };
      assertPending();
      if (receipt && stamp) {
        receiptPath(root, stamp, definitionMember(files, sharedVenue), sharedVenue, true);
        // Publish the captured bytes, independently of any externally mutable journal name.
        writeWhole(receipt, bytes, true, assertPending, 0o600);
        if (!readEnvelope(receipt)?.equals(bytes)) throw new Error("Definition migration receipt changed before commit");
        removeOwned(pending, bytes);
        if (!readEnvelope(receipt)?.equals(bytes)) throw new Error("Committed definition migration receipt changed");
        removeOwned(anchor, bytes);
      } else {
        // The V1 decision is the final unlink of pending, including across a crash.
        removeOwned(anchor, bytes);
        assertPending();
        rmSync(pending);
      }
      return stamp;
    },
    recover: () => recoverJournal(root, bytes),
  };
}

export function prepareMigrationJournal(root: string, files: readonly MigrationFile[], kind: JournalKind = "definition", at = new Date(), sharedVenue?: string): () => string | undefined {
  return startMigrationJournal(root, files, kind, at, sharedVenue).commit;
}

/** Publish all prepared files under the caller’s writer lock, or roll them back before returning. */
export function publishMigrationFiles(root: string, files: readonly MigrationFile[], kind: JournalKind, options: {
  at?: Date; write?: typeof writeWhole; checkPublished?: () => void; requireRecovery: () => void; sharedVenue?: string;
}): string | undefined {
  const write = options.write ?? writeWhole;
  const journal = startMigrationJournal(root, files, kind, options.at, options.sharedVenue);
  try {
    for (const member of files) {
      writeImage(root, member.file, member.after, imageHash(member.before), member.mode, () => journal.checkMember(member.file), write);
    }
    options.checkPublished?.();
    for (const member of files) {
      if (!matchesImage(root, member.file, imageHash(member.after), member.mode)) throw new Error("Definition migration publication changed: " + member.file);
    }
    return journal.commit();
  } catch (error) {
    try {
      const committed = journal.recover();
      if (committed) return committed;
    } catch (recoveryError) {
      options.requireRecovery();
      throw new AggregateError([error, recoveryError], "Definition migration needs recovery", { cause: recoveryError });
    }
    throw error;
  }
}

/** An embedded runtime has no ownership of the data root and cannot recover it itself. */
export function assertDefinitionMigrationSettled(root: string): void {
  if (lstatSync(path.join(root, journalName), { throwIfNoEntry: false }) || preparedAnchor(root)) throw new Error(say(
    "Une migration de définition est en attente. Ouvrez le dossier avec le serveur ou la CLI pour la récupérer.",
    "A definition migration is pending. Open the data with the server or offline CLI to recover it.",
  ));
}

/** Called before a server or offline CLI opens any venue/show stores, under its data-root lease. */
export function recoverDefinitionMigrationOnStartup(root: string): void {
  if (lstatSync(path.join(root, journalName), { throwIfNoEntry: false }) || preparedAnchor(root)) {
    withDefinitionLocks([path.join(root, "fixtures")], false, () => recoverDefinitionMigration(root));
  }
  adoptVenueSharedHistory(root);
}

/** Moves the versions of shared definitions an earlier build kept in the venue that edited them
 * (`fixture-definitions/shared/<file>` and their receipts) into the common history. An entry already
 * there stays; nothing else is touched. */
export function adoptVenueSharedHistory(root: string): void {
  const venues = path.join(root, "backups", "venues");
  if (!lstatSync(venues, { throwIfNoEntry: false })?.isDirectory()) return;
  const common = sharedHistoryRoot(root);
  const move = (from: string, to: string) => {
    if (lstatSync(to, { throwIfNoEntry: false })) return;
    mkdirSync(path.dirname(to), { recursive: true });
    renameSync(from, to);
  };
  for (const venue of readdirSync(venues)) {
    const history = path.join(venues, venue);
    if (!ID_RE.test(venue) || !lstatSync(history).isDirectory()) continue;
    for (const stamp of readdirSync(history)) {
      const folder = path.join(history, stamp);
      if (!/^[\w-]+$/.test(stamp) || !lstatSync(folder).isDirectory()) continue;
      const versions = path.join(folder, "fixture-definitions", "shared");
      if (lstatSync(versions, { throwIfNoEntry: false })?.isDirectory()) {
        for (const leaf of readdirSync(versions)) if (qxfLeaf(leaf)) move(path.join(versions, leaf), path.join(common, stamp, "fixture-definitions", leaf));
      }
      const receipts = path.join(folder, "definition-migrations");
      if (!stampPattern.test(stamp) || !lstatSync(receipts, { throwIfNoEntry: false })?.isDirectory()) continue;
      for (const name of readdirSync(receipts)) {
        const file = path.join(receipts, name);
        const bytes = readEnvelope(file);
        let record: Receipt;
        try { record = receiptSchema.parse(JSON.parse(bytes?.toString("utf8") ?? "")); } catch { continue; }
        const shared = record.members.find(member => member.file.startsWith("fixtures/"));
        const leaf = shared?.file.slice("fixtures/".length);
        if (!sharedVenueOf(record) || !leaf || !qxfLeaf(leaf) || name !== path.basename(migrationHistoryFile("shared/" + leaf))) continue;
        move(file, path.join(common, stamp, migrationHistoryFile(leaf)));
      }
    }
  }
}

export function recoverDefinitionMigration(root: string): string | undefined {
  return recoverJournal(root);
}

function recoverJournal(root: string, expected?: Buffer): string | undefined {
  const pending = path.join(root, journalName);
  const named = preparedAnchor(root);
  const anchored = named ? readEnvelope(path.join(root, named)) : undefined;
  const pendingBytes = readEnvelope(pending);
  const bytes = expected ?? anchored ?? pendingBytes;
  if (!bytes) return;
  const name = anchorName(bytes);
  if ((named && (named !== name || !anchored || !anchored.equals(bytes))) || (pendingBytes && !pendingBytes.equals(bytes))) {
    throw new Error("Conflicting definition migration journal; recovery suspended");
  }
  const anchor = path.join(root, name);
  // If an external tool removed both names while this writer was alive, re-establish a
  // durable undo record before the first rollback write. A later SIGKILL can then resume.
  if (!named && !pendingBytes) writeWhole(anchor, bytes, true, undefined, 0o600);
  const finishRecovery = () => {
    removeOwned(pending, bytes);
    removeOwned(anchor, bytes);
  };
  const record = journalSchema.parse(JSON.parse(bytes.toString("utf8")));
  const { members } = record;
  const kind = record.version !== 1 ? "definition" : record.kind ?? "definition";
  const sharedVenue = sharedVenueOf(record);
  checkMemberSet(members, kind, sharedVenue);
  const venue = checkMigrationShows(root, members, kind, sharedVenue);
  if (record.version !== 1) {
    decodeReceipt(record);
    const receipt = readEnvelope(receiptPath(root, record.stamp, definitionMember(members, sharedVenue), sharedVenue));
    if (receipt) {
      if (!receipt.equals(bytes)) throw new Error("Conflicting definition migration history: " + record.stamp);
      for (const member of members) {
        if (!matchesImage(root, member.file, member.afterHash, "mode" in member ? member.mode : undefined)) throw new Error("Committed definition migration changed: " + member.file);
      }
      finishRecovery();
      return record.stamp;
    }
  } else {
    if (bytes.length > MAX_MIGRATION_BYTES) throw new Error("Invalid definition migration recovery journal");
  }
  const restore = members.flatMap(member => {
    const { file, before, beforeHash, afterHash } = member;
    const mode = "mode" in member ? member.mode : undefined;
    const original = before === null ? null : Buffer.from(before, "base64");
    if (imageHash(original) !== beforeHash) throw new Error("Damaged definition migration journal: " + file);
    if (matchesImage(root, file, beforeHash, mode)) return [];
    if (!matchesImage(root, file, afterHash, mode)) throw new Error(say(
      `Récupération de définition suspendue : ${file} a changé. Le journal ${journalName} est conservé.`,
      `Definition recovery stopped: ${file} changed. The journal ${journalName} has been kept.`,
    ));
    return [{ file, original, afterHash, mode }];
  });
  for (const { file, original, afterHash, mode } of restore.reverse()) {
    writeImage(root, file, original, afterHash, mode, () => {
      const [scope, id] = checkedParts(file);
      if (venue && scope === "shows") checkShowMembership(root, venue, id);
    }, writeWhole);
  }
  checkMigrationShows(root, members, kind, sharedVenue);
  for (const member of members) {
    if (!matchesImage(root, member.file, member.beforeHash, "mode" in member ? member.mode : undefined)) throw new Error("Definition migration recovery changed: " + member.file);
  }
  finishRecovery();
}
