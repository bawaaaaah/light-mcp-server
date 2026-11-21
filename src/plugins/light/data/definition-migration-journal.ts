/** Process-crash recovery for a multi-file definition edit. The published journal is the undo
 * record until a single unlink commits the set. Startup recovers under the data-root lease. */
import { createHash, randomUUID } from "node:crypto";
import { linkSync, lstatSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { say } from "../../../core/lang.js";
import { withDefinitionLocks } from "../venue/definition-lock.js";
import { parseLibraryId, writeWhole } from "../venue/library.js";
import { ID_RE } from "./store.js";

const journalName = ".definition-migration.pending.json";
export const MAX_MIGRATION_BYTES = 64 * 1024 * 1024;
export const MAX_MIGRATION_MEMBERS = 8192;
const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
type JournalKind = "definition" | "fixture-tracks";
const journalSchema = z.object({ version: z.literal(1), kind: z.literal("fixture-tracks").optional(), members: z.array(z.object({
  file: z.string(), before: z.base64(), beforeHash: sha256, afterHash: sha256,
}).strict()).min(1).max(MAX_MIGRATION_MEMBERS) }).strict();

export interface MigrationFile { file: string; before: Buffer; after: Buffer }

/** Only existing regular entity/definition files directly under their expected collections. */
export function migrationFilePath(root: string, file: string): string {
  const [scope, id, collection, leaf, ...more] = file.split("/");
  const json = leaf?.endsWith(".json") && ID_RE.test(leaf.slice(0, -5));
  const qxf = leaf?.endsWith(".qxf") && !(process.platform === "win32" && leaf.includes(":")) &&
    parseLibraryId("venue/" + leaf).file === leaf;
  const allowed = scope === "venues" && (collection === "fixture-definitions" ? qxf : json && ["fixtures", "canvases"].includes(collection))
    || scope === "shows" && json && ["looks", "faders"].includes(collection);
  if (!allowed || !id || !ID_RE.test(id) || more.length || file.includes("\\")) throw new Error("Invalid definition migration path: " + file);
  let full = root;
  for (const part of [scope, id, collection, leaf]) {
    full = path.join(full, part);
    const stat = lstatSync(full);
    if (part === leaf ? !stat.isFile() : !stat.isDirectory()) throw new Error("Unexpected definition migration member: " + file);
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

/** Check every precondition first, including duplicate paths and the total recovery size. */
export function prepareMigrationJournal(root: string, files: readonly MigrationFile[], kind: JournalKind = "definition"): () => void {
  checkMemberSet(files, kind);
  if (files.reduce((size, f) => size + f.before.length + f.after.length, 0) > MAX_MIGRATION_BYTES) throw new Error("Definition migration exceeds recovery limit");
  const members = files.map(({ file, before, after }) => {
    if (!readMigrationFile(root, file).equals(before)) throw new Error("Definition migration member changed: " + file);
    return { file, before: before.toString("base64"), beforeHash: hash(before), afterHash: hash(after) };
  });
  const bytes = Buffer.from(JSON.stringify({ version: 1, ...(kind === "definition" ? {} : { kind }), members }));
  if (bytes.length > MAX_MIGRATION_BYTES) throw new Error("Definition migration journal exceeds recovery limit");
  const pending = path.join(root, journalName);
  const temporary = pending + "." + randomUUID();
  try {
    writeFileSync(temporary, bytes, { flag: "wx", mode: 0o600, flush: true });
    linkSync(temporary, pending); // never replace an unresolved earlier migration
  } finally { rmSync(temporary, { force: true }); }
  return () => rmSync(pending);
}

/** Publish all prepared files under the caller’s writer lock, or roll them back before returning. */
export function publishMigrationFiles(root: string, files: readonly MigrationFile[], kind: JournalKind, options: {
  write?: typeof writeWhole; checkPublished?: () => void; requireRecovery: () => void;
}): void {
  const write = options.write ?? writeWhole;
  const commit = prepareMigrationJournal(root, files, kind);
  try {
    for (const member of files) {
      const target = path.join(root, member.file);
      write(target, member.after, false, () => {
        if (!readMigrationFile(root, member.file).equals(member.before)) throw new Error("Definition migration member changed: " + member.file);
      }, lstatSync(target).mode & 0o777);
    }
    options.checkPublished?.();
    for (const member of files) {
      if (!readMigrationFile(root, member.file).equals(member.after)) throw new Error("Definition migration publication changed: " + member.file);
    }
    commit();
  } catch (error) {
    try {
      recoverDefinitionMigration(root);
    } catch (recoveryError) {
      options.requireRecovery();
      throw new AggregateError([error, recoveryError], "Definition migration needs recovery", { cause: recoveryError });
    }
    throw error;
  }
}

/** An embedded runtime has no ownership of the data root and cannot recover it itself. */
export function assertDefinitionMigrationSettled(root: string): void {
  if (lstatSync(path.join(root, journalName), { throwIfNoEntry: false })) throw new Error(say(
    "Une migration de définition est en attente. Ouvrez le dossier avec le serveur ou la CLI pour la récupérer.",
    "A definition migration is pending. Open the data with the server or offline CLI to recover it.",
  ));
}

/** Called before a server or offline CLI opens any venue/show stores, under its data-root lease. */
export function recoverDefinitionMigrationOnStartup(root: string): void {
  if (lstatSync(path.join(root, journalName), { throwIfNoEntry: false })) {
    withDefinitionLocks([path.join(root, "fixtures")], false, () => recoverDefinitionMigration(root));
  }
}

export function recoverDefinitionMigration(root: string): void {
  const pending = path.join(root, journalName);
  const stat = lstatSync(pending, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.size > MAX_MIGRATION_BYTES) throw new Error("Invalid definition migration recovery journal");
  const { members, kind } = journalSchema.parse(JSON.parse(readFileSync(pending, "utf8")));
  checkMemberSet(members, kind ?? "definition");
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
    writeWhole(full, original, false, () => {
      if (hash(readMigrationFile(root, file)) !== afterHash) throw new Error("Concurrent definition migration recovery change: " + file);
    }, lstatSync(full).mode & 0o777);
  }
  for (const { file, beforeHash } of members) {
    if (hash(readMigrationFile(root, file)) !== beforeHash) throw new Error("Definition migration recovery changed: " + file);
  }
  rmSync(pending);
}
