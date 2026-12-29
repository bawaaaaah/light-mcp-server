/** File-backed leaves of an installation archive. Each path has exactly one owner. */
import { createHash } from "node:crypto";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { z } from "zod";
import { say } from "../../../core/lang.js";
import { GOBO_REFERENCE_PREFIX, managedGoboKey } from "../venue/gobo-reference.js";
import { checkGoboBytes, isArchiveGobo, managedArtworkReferences } from "./archive-gobos.js";
import { TrashMetaSchema } from "../venue/library.js";
import { MAX_ARCHIVE_BYTES } from "./archive.js";
import { MAX_DEFINITION_BYTES } from "./archive-fixtures.js";
import { decryptInstallSecret, encryptInstallSecret } from "./install-secrets.js";
import { ID_RE, stableStringify } from "./store.js";

const MAX_PATHS = 65535 - 1; // classic ZIP, with one entry reserved for the manifest
const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;
export const InstallKindSchema = z.enum(["show", "venue", "definition", "intention", "colour", "knowledge", "ableton", "qlc", "trash", "history", "setting", "user", "role", "secret"]);
export type InstallKind = z.infer<typeof InstallKindSchema>;
const itemSchema = z.object({
  key: z.string(), kind: InstallKindSchema, label: z.string(), manufacturer: z.string().optional(), unavailable: z.string().optional(),
  /** Canonical ZIP members belonging to this definition; several leaves can share one. */
  gobos: z.array(z.string()).optional(),
  dependencies: z.array(z.string()), paths: z.array(z.string()), digest: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();
export type InstallItem = z.infer<typeof itemSchema>;
const manifestSchema = z.object({ format: z.literal("light-installation"), version: z.literal(1), createdAt: z.iso.datetime(), encrypted: z.boolean().default(false), items: z.array(itemSchema) }).strict();

export interface InstallContent {
  manifest: z.infer<typeof manifestSchema>;
  files: ReadonlyMap<string, Uint8Array>;
}

const invalid = (detail: string) => new Error(say(`Archive d’installation invalide (${detail})`, `Invalid installation archive (${detail})`));

/** Only names portable between the filesystems supported by the CLI are admitted. */
export function portableInstallPath(name: string): boolean {
  return name.length <= 1024 && name.split("/").every((part) => part.length > 0 && part.length <= 255 && !part.startsWith(".") && !part.endsWith(".") && !part.endsWith(" ")
    && !/[<>:"\\|?*]/.test(part) && !Array.from(part).some((ch) => ch.charCodeAt(0) < 32)
    && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part) && !part.startsWith("__NO_COMMIT__"));
}

/** The allowlist is shared by local enumeration and ZIP decoding. An imported key never chooses its own destination. */
export function installOwner(name: string): { key: string; kind: InstallKind } | undefined {
  if (!portableInstallPath(name)) return;
  const parts = name.split("/");
  const [base, id, folder, file] = parts;
  if ((base === "shows" || base === "venues") && id && ID_RE.test(id)) {
    if (base === "venues" && parts.length === 4 && folder === "fixture-definitions" && file?.endsWith(".qxf")) return { key: name, kind: "definition" };
    if (parts.length > 2 && name.endsWith(".json") && folder !== "fixture-definitions") return { key: `${base}/${id}`, kind: base === "shows" ? "show" : "venue" };
  }
  if (base === "backups") {
    if (id === "deleted-definitions" && parts.length === 4 && (file === "meta.json" || file.endsWith(".qxf"))) return { kind: "trash", key: parts.slice(0, 3).join("/") };
    if ((parts.length === 2 && name.endsWith(".lightshow")) || (["shows", "venues", "private", "deleted", "deleted-venues", "shared-definitions", "deleted-history", "deleted-venue-history"].includes(id) && parts.length >= 4 && /\.(json|qxf)$/.test(name)) || (/^restore-[\w-]+$/.test(id) && ["show","venue","fixtures"].includes(folder) && /\.(json|qxf)$/.test(name))) return { kind: "history", key: name };
  }
  const machineKind = base === "settings" ? "setting" : base === "users" ? "user" : base === "roles" ? "role" : base === "secrets" ? "secret" : undefined;
  if (machineKind && parts.length === 2 && id?.endsWith(".json")) return { key: name, kind: machineKind };
  if (base === "fixtures" && parts.length === 2 && id?.endsWith(".qxf")) return { key: name, kind: "definition" };
  if (base === "private") {
    if (parts.length === 3 && folder?.endsWith(".json") && ID_RE.test(folder.slice(0, -5)) && (id === "intentions" || id === "colours")) return { key: name, kind: id === "intentions" ? "intention" : "colour" };
    if (name === "private/knowledge.json") return { key: name, kind: "knowledge" };
    if (parts.length >= 2 && /\.(als|adg|alc)$/i.test(name)) return { key: name, kind: "ableton" };
  }
  if (base === "imports" && parts.length >= 2 && /\.qxw$/i.test(name)) return { key: name, kind: "qlc" };
  return undefined;
}

function kindOfKey(key: string): InstallKind | undefined {
  const [folder, id, more] = key.split("/");
  if (!more && id && ID_RE.test(id) && (folder === "shows" || folder === "venues")) return folder === "shows" ? "show" : "venue";
  if (key.startsWith("backups/deleted-definitions/") && key.split("/").length === 3 && portableInstallPath(key)) return "trash";
  const owner = installOwner(key);
  return owner?.key === key ? owner.kind : undefined;
}

export function checkInstallSize(name: string, size: number): void {
  if (isArchiveGobo(name, size)) return;
  const limit = name === "manifest.json" ? MAX_MANIFEST_BYTES : name.endsWith(".qxf") ? MAX_DEFINITION_BYTES : MAX_ARCHIVE_BYTES;
  if (size > limit) throw invalid(say(`fichier trop gros : ${name}`, `file too large: ${name}`));
}

/** JSON whitespace/key order is immaterial, while a binary must compare byte for byte. */
export function installDigest(paths: readonly string[], read: (name: string) => Uint8Array): string {
  const hash = createHash("sha256");
  for (const name of paths.slice().sort()) {
    const bytes = read(name);
    let data: string | Uint8Array = bytes;
    if (name.endsWith(".json")) {
      try {
        data = stableStringify(JSON.parse(strFromU8(bytes)));
      } catch (error) {
        if (installOwner(name)?.kind !== "history") throw error;
        // History is archival, including entries that were already damaged at the source.
      }
    }
    hash.update(name).update("\0").update(createHash("sha256").update(data).digest());
  }
  return hash.digest("hex");
}

export const foldedInstallPath = (name: string): string => name.normalize("NFC").toLowerCase();

export const isInstallMachineKind = (kind: InstallKind): boolean => ["setting", "user", "role", "secret"].includes(kind);

const isSecretKey = (key: string): boolean => installOwner(key)?.kind === "secret";

/** Secret entries left out, and every dependency naming one (an item's key is also its path for them). */
export function withoutSecretItems(items: readonly InstallItem[]): InstallItem[] {
  return items.filter((item) => item.kind !== "secret").map((item) => ({ ...item, dependencies: item.dependencies.filter((key) => !isSecretKey(key)) }));
}

/** An archive as read by a caller who sees no secret entry: none of its secrets, nor that it holds or encrypts any. */
export function withoutSecretContent({ manifest, files }: InstallContent): InstallContent {
  return { manifest: { ...manifest, encrypted: false, items: withoutSecretItems(manifest.items) }, files: new Map(Array.from(files).filter(([name]) => !isSecretKey(name))) };
}

/** The keys of a selection that name no secret entry. */
export const withoutSecretKeys = (keys: readonly string[]): string[] => keys.filter((key) => !isSecretKey(key));

export function validateInstallTrash(item: InstallItem, read: (name: string) => Uint8Array): void {
  const note = item.key + "/meta.json";
  if (!/^[\w-]+$/.test(item.key.split("/").at(-1) ?? "") || !item.paths.includes(note) || item.paths.length !== 2) {
    throw invalid(item.key);
  }
  const parsed = TrashMetaSchema.safeParse(JSON.parse(strFromU8(read(note))));
  if (!parsed.success || (parsed.data.venue !== undefined && !ID_RE.test(parsed.data.venue)) ||
      !item.paths.includes(item.key + "/" + parsed.data.file)) {
    throw invalid(item.key);
  }
}

export function selectInstallItems(items: readonly InstallItem[], selected: readonly string[]): InstallItem[] {
  const keys = new Set(selected);
  const result = items.filter((item) => keys.has(item.key));
  if (result.length !== keys.size) throw invalid(say("sélection périmée ou inconnue", "unknown or stale selection"));
  return result;
}

/** Attachments are shared ZIP members. Each definition's claims must exactly match the
 * included artwork that its real QXF references, including when two definitions use one blob. */
function verifyInstallArtwork(items: readonly InstallItem[], files: ReadonlyMap<string, Uint8Array>): Set<string> {
  const names = new Set(Array.from(files.keys()).filter((name) => name.startsWith(GOBO_REFERENCE_PREFIX)));
  const claimed = new Set<string>();
  for (const item of items) {
    if (item.gobos && item.kind !== "definition") throw invalid(item.key);
    if (item.kind !== "definition" || (!names.size && !item.gobos?.length)) continue;
    const refs = managedArtworkReferences([files.get(item.key)!], true);
    const expected = Array.from(refs).filter((name) => names.has(name));
    const listed = new Set(item.gobos);
    if (listed.size !== (item.gobos?.length ?? 0) || listed.size !== expected.length || expected.some((ref) => !listed.has(ref))) throw invalid(item.key);
    for (const name of listed) claimed.add(name);
  }
  if (claimed.size !== names.size) throw invalid("gobos");
  for (const name of names) checkGoboBytes(name, files.get(name)!);
  return names;
}

export async function packInstall(items: readonly InstallItem[], selected: readonly string[], read: (name: string) => Uint8Array, now = new Date(), password?: string): Promise<Uint8Array> {
  const chosen = selectInstallItems(items, selected).map((item) => ({ ...item }));
  const manifest = { format: "light-installation", version: 1, createdAt: now.toISOString(), items: chosen, encrypted: Boolean(password && chosen.some((item) => item.kind === "secret")) };
  const files: Record<string, Uint8Array> = { "manifest.json": strToU8(JSON.stringify(manifest)) };
  checkInstallSize("manifest.json", files["manifest.json"].byteLength);
  let total = files["manifest.json"].byteLength;
  const seen = new Set<string>();
  for (const item of chosen) {
    if (item.unavailable) throw invalid(item.unavailable);
    const digest = installDigest(item.paths, (name) => {
      const owner = installOwner(name);
      if (owner?.key !== item.key || owner.kind !== item.kind || seen.has(foldedInstallPath(name)) || seen.size >= MAX_PATHS) throw invalid(name);
      seen.add(foldedInstallPath(name));
      const bytes = read(name);
      checkInstallSize(name, bytes.byteLength);
      total += bytes.byteLength;
      if (total > MAX_ARCHIVE_BYTES) throw invalid(say("archive trop grosse", "archive too large"));
      return files[name] = bytes;
    });
    if (digest !== item.digest) throw invalid(say(`modifié depuis l’aperçu : ${item.key}`, `changed since preview: ${item.key}`));
    if (item.kind === "secret" && password) for (const name of item.paths) {
      const plain = files[name];
      files[name] = await encryptInstallSecret(Buffer.from(plain), password, name);
      item.digest = createHash("sha256").update(files[name]).digest("hex");
      total += files[name].length - plain.length;
      if (total > MAX_ARCHIVE_BYTES) throw invalid(say("archive trop grosse", "archive too large"));
    }
  }
  for (const item of chosen) for (const name of item.gobos ?? []) {
    if (!managedGoboKey(name) || item.kind !== "definition") throw invalid(item.key);
    if (Object.hasOwn(files, name)) continue;
    if (seen.size >= MAX_PATHS) throw invalid(name);
    const bytes = read(name);
    checkInstallSize(name, bytes.byteLength);
    total += bytes.byteLength;
    if (total > MAX_ARCHIVE_BYTES) throw invalid(say("archive trop grosse", "archive too large"));
    seen.add(name);
    files[name] = bytes;
  }
  verifyInstallArtwork(chosen, new Map(Object.entries(files)));
  files["manifest.json"] = strToU8(JSON.stringify(manifest));
  return zipSync(files, { level: 6, mtime: new Date(2026, 0, 1) });
}

/** Validate the manifest, declared sizes, inventory, ownership and digests before exposing any contents for restore. */
export async function readInstall(bytes: Uint8Array, password?: string, selected?: ReadonlySet<string>): Promise<InstallContent> {
  const seen = new Set<string>();
  const sizes = new Map<string, number>();
  let total = 0;
  const entries = unzipSync(bytes, { filter(entry) {
    const name = entry.name;
    if (name !== "manifest.json" && !isArchiveGobo(name, entry.originalSize) && !installOwner(name)) throw invalid(name);
    const normalized = foldedInstallPath(name);
    if (seen.has(normalized) || seen.size > MAX_PATHS) throw invalid(name);
    seen.add(normalized);
    checkInstallSize(name, entry.originalSize);
    if (entry.compression === 0 && entry.size !== entry.originalSize) throw invalid(name);
    sizes.set(name, entry.originalSize);
    total += entry.originalSize;
    if (total > MAX_ARCHIVE_BYTES) throw invalid(say("archive trop grosse", "archive too large"));
    return true;
  } });
  let extracted = 0;
  for (const [name, data] of Object.entries(entries)) {
    if (data.byteLength !== sizes.get(name)) throw invalid(name);
    extracted += data.byteLength;
    if (extracted > MAX_ARCHIVE_BYTES) throw invalid(say("archive trop grosse", "archive too large"));
  }
  const raw = entries["manifest.json"];
  if (!raw) throw invalid("manifest.json");
  const manifest = manifestSchema.parse(JSON.parse(strFromU8(raw)));
  const files = new Map<string, Uint8Array>(Object.entries(entries));
  files.delete("manifest.json");
  const keys = new Set<string>();
  const claimed = new Set<string>();
  for (const item of manifest.items) {
    if (item.unavailable || keys.has(foldedInstallPath(item.key)) || kindOfKey(item.key) !== item.kind || !item.dependencies.every(kindOfKey)) throw invalid(item.key);
    keys.add(foldedInstallPath(item.key));
    if (!item.paths.length && item.kind !== "venue" && item.kind !== "show") throw invalid(item.key);
    const encrypted = item.kind === "secret" && manifest.encrypted;
    const unlock = Boolean(encrypted && password && (!selected || selected.has(item.key)));
    for (const name of item.paths) {
      const data = files.get(name);
      if (!data || installOwner(name)?.key !== item.key || claimed.has(name)) throw invalid(name);
      claimed.add(name);
      if (encrypted && createHash("sha256").update(data).digest("hex") !== item.digest) throw invalid(item.key);
      if (unlock && password) files.set(name, await decryptInstallSecret(Buffer.from(data), password, name));
    }
    if (unlock) item.digest = installDigest(item.paths, (name) => files.get(name)!);
    else if (!encrypted && installDigest(item.paths, (name) => files.get(name)!) !== item.digest) throw invalid(item.key);
    if (item.kind === "trash") validateInstallTrash(item, (name) => files.get(name)!);
  }
  for (const name of verifyInstallArtwork(manifest.items, files)) claimed.add(name);
  if (claimed.size !== files.size) throw invalid(say("fichiers non déclarés", "undeclared files"));
  return { manifest, files };
}
