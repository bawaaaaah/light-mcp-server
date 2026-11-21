/** Process-crash recovery for a multi-file definition edit. A definition commits by atomically publishing its
 * journal in the venue history. Track-only V1 batches still commit by unlinking the journal. Startup recovers under the data-root lease. */
import { createHash, randomUUID } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
const receiptSchema = z.object({
  version: z.literal(2), stamp: z.string().regex(stampPattern),
  members: z.array(z.object({ file: z.string(), before: z.base64(), after: z.base64(), beforeHash: sha256, afterHash: sha256 }).strict()).min(1).max(MAX_MIGRATION_MEMBERS),
}).strict();
const journalSchema = z.discriminatedUnion("version", [legacyJournalSchema, receiptSchema]);
// Both images can occupy 64 MiB before base64 encoding. Bound paths and the JSON envelope too.
const maxEnvelopeBytes = Math.ceil(MAX_MIGRATION_BYTES * 4 / 3) + MAX_MIGRATION_MEMBERS * 1024;
type Receipt = z.infer<typeof receiptSchema>;

export const migrationHistoryFile = (definitionName: string): string => "definition-migrations/" + hash(Buffer.from(definitionName)) + ".json";

export interface MigrationFile { file: string; before: Buffer; after: Buffer }

/** Only existing regular entity/definition files directly under their expected collections. */
function checkedParts(file: string): [string, string, string, string] {
  const [scope, id, collection, leaf, ...more] = file.split("/");
  const json = leaf?.endsWith(".json") && ID_RE.test(leaf.slice(0, -5));
  const qxf = leaf?.endsWith(".qxf") && !(process.platform === "win32" && leaf.includes(":")) &&
    parseLibraryId("venue/" + leaf).file === leaf;
  const allowed = scope === "venues" && (collection === "fixture-definitions" ? qxf : json && ["fixtures", "canvases"].includes(collection))
    || scope === "shows" && json && ["looks", "faders"].includes(collection);
  if (!allowed || !id || !ID_RE.test(id) || more.length || file.includes("\\")) throw new Error("Invalid definition migration path: " + file);
  return [scope, id, collection, leaf];
}

export function migrationFilePath(root: string, file: string): string {
  const parts = checkedParts(file);
  let full = root;
  for (const [i, part] of parts.entries()) {
    full = path.join(full, part);
    const stat = lstatSync(full);
    if (i === parts.length - 1 ? !stat.isFile() : !stat.isDirectory()) throw new Error("Unexpected definition migration member: " + file);
  }
  return full;
}

export function readMigrationFile(root: string, file: string): Buffer {
  const full = migrationFilePath(root, file);
  if (lstatSync(full).size > MAX_MIGRATION_BYTES) throw new Error("Definition migration member exceeds recovery limit: " + file);
  return readFileSync(full);
}

function checkMemberSet(members: readonly { file: string }[], kind: JournalKind): void {
  const names = members.map(member => member.file);
  const invalid = () => new Error("Invalid definition migration member set");
  if (!names.length || names.length > MAX_MIGRATION_MEMBERS || new Set(names).size !== names.length) throw invalid();
  if (kind === "fixture-tracks") {
    const trackVenue = names[0]!.split("/")[1];
    if (names.some(name => {
      const [scope, id, collection] = name.split("/");
      return scope !== "venues" || id !== trackVenue || collection !== "fixtures";
    })) throw invalid();
    return;
  }
  const definitions = names.filter(file => file.split("/")[2] === "fixture-definitions");
  const venue = definitions[0]?.split("/")[1];
  if (definitions.length !== 1 || names.some(file => file.startsWith("venues/") && file.split("/")[1] !== venue)) throw invalid();
}

function definitionMember(members: readonly { file: string }[]): string {
  checkMemberSet(members, "definition");
  return members.find(member => member.file.split("/")[2] === "fixture-definitions")!.file;
}

function receiptPath(root: string, stamp: string, definition: string, create = false): string {
  if (!stampPattern.test(stamp)) throw new Error("Invalid migration history stamp");
  const [scope, venue, collection, name] = checkedParts(definition);
  if (scope !== "venues" || collection !== "fixture-definitions") throw new Error("Invalid migration history definition");
  const relative = migrationHistoryFile(name);
  let folder = root;
  for (const part of ["backups", "venues", venue, stamp, path.dirname(relative)]) {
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
  checkMemberSet(receipt.members, "definition");
  let size = 0;
  const files = new Map<string, MigrationFile>();
  for (const member of receipt.members) {
    checkedParts(member.file);
    const before = Buffer.from(member.before, "base64");
    const after = Buffer.from(member.after, "base64");
    size += before.length + after.length;
    if (size > MAX_MIGRATION_BYTES || hash(before) !== member.beforeHash || hash(after) !== member.afterHash) {
      throw new Error("Damaged definition migration record: " + member.file);
    }
    files.set(member.file, { file: member.file, before, after });
  }
  return files;
}

export interface MigrationHistory {
  files: ReadonlyMap<string, MigrationFile>;
  revision: string;
  isCurrent(): boolean;
}

export const isMigrationStamp = (stamp: string): boolean => stampPattern.test(stamp);

export function readMigrationHistory(root: string, stamp: string, definition: string): MigrationHistory | undefined {
  if (!stampPattern.test(stamp)) return undefined;
  const bytes = readEnvelope(receiptPath(root, stamp, definition));
  if (!bytes) return undefined;
  const record = receiptSchema.parse(JSON.parse(bytes.toString("utf8")));
  if (record.stamp !== stamp || definitionMember(record.members) !== definition) throw new Error("Mismatched definition migration history");
  const revision = hash(bytes);
  return { files: decodeReceipt(record), revision, isCurrent() {
    const current = readEnvelope(receiptPath(root, stamp, definition));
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

function checkMigrationShows(root: string, members: readonly { file: string }[], kind: JournalKind): string | undefined {
  if (kind === "fixture-tracks") return undefined;
  const [, venue] = checkedParts(definitionMember(members));
  const shows = new Set<string>();
  for (const { file } of members) {
    const [scope, id] = checkedParts(file);
    if (scope === "shows") shows.add(id);
  }
  for (const id of shows) checkShowMembership(root, venue, id);
  return venue;
}

/** Check every precondition first, including duplicate paths and the total recovery size. */
function startMigrationJournal(root: string, files: readonly MigrationFile[], kind: JournalKind, at = new Date()) {
  checkMemberSet(files, kind);
  const venue = checkMigrationShows(root, files, kind);
  if (preparedAnchor(root)) throw new Error("A prepared definition migration needs recovery");
  if (files.reduce((size, f) => size + f.before.length + f.after.length, 0) > MAX_MIGRATION_BYTES) throw new Error("Definition migration exceeds recovery limit");
  const stamp = kind === "definition" ? at.toISOString().replace(/[:.]/g, "-") + "-" + randomUUID() + "-migration" : undefined;
  const receipt = stamp && receiptPath(root, stamp, definitionMember(files));
  if (receipt && lstatSync(receipt, { throwIfNoEntry: false })) throw new Error("Definition migration history already exists");
  const members = files.map(({ file, before, after }) => {
    if (!readMigrationFile(root, file).equals(before)) throw new Error("Definition migration member changed: " + file);
    return { file, before: before.toString("base64"), beforeHash: hash(before), afterHash: hash(after), ...(stamp && { after: after.toString("base64") }) };
  });
  const bytes = Buffer.from(JSON.stringify(stamp ? { version: 2, stamp, members } : { version: 1, kind, members }));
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
      checkMigrationShows(root, files, kind);
      const assertPending = () => {
        if (!readEnvelope(pending)?.equals(bytes)) throw new Error("Definition migration journal changed before commit");
      };
      assertPending();
      if (receipt && stamp) {
        receiptPath(root, stamp, definitionMember(files), true);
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

export function prepareMigrationJournal(root: string, files: readonly MigrationFile[], kind: JournalKind = "definition", at = new Date()): () => string | undefined {
  return startMigrationJournal(root, files, kind, at).commit;
}

/** Publish all prepared files under the caller’s writer lock, or roll them back before returning. */
export function publishMigrationFiles(root: string, files: readonly MigrationFile[], kind: JournalKind, options: {
  at?: Date; write?: typeof writeWhole; checkPublished?: () => void; requireRecovery: () => void;
}): string | undefined {
  const write = options.write ?? writeWhole;
  const journal = startMigrationJournal(root, files, kind, options.at);
  try {
    for (const member of files) {
      const target = path.join(root, member.file);
      const mode = lstatSync(target).mode & 0o777;
      write(target, member.after, false, () => {
        journal.checkMember(member.file);
        if ((lstatSync(target).mode & 0o777) !== mode || !readMigrationFile(root, member.file).equals(member.before)) throw new Error("Definition migration member changed: " + member.file);
      }, mode);
    }
    options.checkPublished?.();
    for (const member of files) {
      if (!readMigrationFile(root, member.file).equals(member.after)) throw new Error("Definition migration publication changed: " + member.file);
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
  const kind = record.version === 2 ? "definition" : record.kind ?? "definition";
  checkMemberSet(members, kind);
  const venue = checkMigrationShows(root, members, kind);
  if (record.version === 2) {
    decodeReceipt(record);
    const receipt = readEnvelope(receiptPath(root, record.stamp, definitionMember(members)));
    if (receipt) {
      if (!receipt.equals(bytes)) throw new Error("Conflicting definition migration history: " + record.stamp);
      for (const member of members) {
        if (hash(readMigrationFile(root, member.file)) !== member.afterHash) throw new Error("Committed definition migration changed: " + member.file);
      }
      finishRecovery();
      return record.stamp;
    }
  } else {
    if (bytes.length > MAX_MIGRATION_BYTES) throw new Error("Invalid definition migration recovery journal");
  }
  const restore = members.flatMap(({ file, before, beforeHash, afterHash }) => {
    const original = Buffer.from(before, "base64");
    if (hash(original) !== beforeHash) throw new Error("Damaged definition migration journal: " + file);
    const current = hash(readMigrationFile(root, file));
    if (current === beforeHash) return [];
    if (current !== afterHash) throw new Error(say(
      `Récupération de définition suspendue : ${file} a changé. Le journal ${journalName} est conservé.`,
      `Definition recovery stopped: ${file} changed. The journal ${journalName} has been kept.`,
    ));
    return [{ file, original, afterHash }];
  });
  for (const { file, original, afterHash } of restore.reverse()) {
    const full = migrationFilePath(root, file);
    const mode = lstatSync(full).mode & 0o777;
    writeWhole(full, original, false, () => {
      const [scope, id] = checkedParts(file);
      if (venue && scope === "shows") checkShowMembership(root, venue, id);
      if ((lstatSync(full).mode & 0o777) !== mode || hash(readMigrationFile(root, file)) !== afterHash) throw new Error("Concurrent definition migration recovery change: " + file);
    }, mode);
  }
  checkMigrationShows(root, members, kind);
  for (const { file, beforeHash } of members) {
    if (hash(readMigrationFile(root, file)) !== beforeHash) throw new Error("Definition migration recovery changed: " + file);
  }
  finishRecovery();
}
