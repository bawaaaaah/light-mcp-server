import { randomUUID } from "node:crypto";
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { say } from "../../../core/lang.js";
import { checkGoboBytes, managedArtworkReferences, type GoboRestoreSummary } from "./archive-gobos.js";
import { GoboImageStore } from "../venue/gobo-image-store.js";
import { managedGoboKey } from "../venue/gobo-reference.js";
import { foldedInstallPath, installDigest, isInstallMachineKind, type InstallContent, type InstallItem } from "./install-archive.js";
import { installPath } from "./install-inventory.js";
import type { InstallMachine } from "./install-machine.js";
import type { InstallPreview } from "./install-plan.js";
import { stableStringify } from "./store.js";
import { withDefinitionLocks } from "../venue/definition-lock.js";
import { ShowSettingsSchema } from "../show/model.js";

export type MachineSnapshot = ReturnType<InstallMachine["snapshot"]>;

export interface InstallChanges {
  writes: Map<string, Uint8Array>;
  gobos?: Map<string, Uint8Array>;
  deletes: Set<string>;
  createFolders: Set<string>;
  removeFolders: Set<string>;
  machine?: ReturnType<InstallMachine["prepare"]>;
}

export function prepareInstallChanges(content: InstallContent, current: readonly InstallItem[], preview: InstallPreview, machine?: InstallMachine, artwork?: GoboImageStore, requested?: ReadonlySet<string>): InstallChanges {
  const existing = new Map(current.map((item) => [item.key, item]));
  const items = new Map(preview.items.map((item) => [item.key, item]));
  const selected = preview.rows.filter((row) => row.selected);
  const copiedVenues = new Map(selected.filter((row) => items.get(row.key)?.kind === "venue" && row.key !== row.target).map((row) => [row.key, row.target]));
  const machineFiles = new Map<string, Uint8Array>();
  const machineRemoved: string[] = [];
  const changes: InstallChanges = { writes: new Map(), deletes: new Set(), createFolders: new Set(), removeFolders: new Set() };
  const needed = new Set<string>();
  for (const row of preview.rows) {
    const item = items.get(row.key)!;
    const inspectIdentical = row.status === "identical" && item.kind === "definition" && (requested?.has(row.key) ?? true);
    if (!row.selected && !inspectIdentical) continue;
    const removed = row.status === "removed";
    if (item.kind === "definition" && !removed) {
      const bytes = content.files.get(item.key)!;
      for (const name of managedArtworkReferences([bytes], true)) needed.add(name);
      if (inspectIdentical) continue;
      for (const name of item.gobos ?? []) (changes.gobos ??= new Map()).set(name, content.files.get(name)!);
      // An identical definition may have been selected solely to recover missing artwork.
      if (existing.get(row.target)?.digest === item.digest) continue;
    }
    if (isInstallMachineKind(item.kind)) {
      if (!machine) { preview.errors.push(say("Services de configuration indisponibles", "Machine settings services unavailable")); continue; }
      if (removed) machineRemoved.push(item.key);
      else for (const name of item.paths) machineFiles.set(name, content.files.get(name)!);
      continue;
    }
    if (item.kind === "venue" || item.kind === "show" || item.kind === "trash") {
      if (removed) { changes.removeFolders.add(row.target); continue; }
      changes.createFolders.add(row.target);
    }
    for (const name of existing.get(row.target)?.paths ?? []) changes.deletes.add(name);
    if (removed) continue;
    for (const source of item.paths) {
      const target = row.target + source.slice(item.key.length);
      changes.deletes.delete(target);
      changes.writes.set(target, content.files.get(source)!);
    }
    if (item.kind === "show" && copiedVenues.size) {
      const name = row.target + "/show.json";
      const data = changes.writes.get(name);
      const raw: unknown = data ? JSON.parse(Buffer.from(data).toString("utf8")) : {};
      const { venue } = ShowSettingsSchema.parse(raw);
      const replacement = copiedVenues.get("venues/" + venue);
      if (replacement && raw && typeof raw === "object") changes.writes.set(name, Buffer.from(stableStringify({ ...raw, venue: replacement.slice("venues/".length) })));
    }
  }
  if (artwork && needed.size) {
    const summary: GoboRestoreSummary = { import: [], missing: [], unchanged: [] };
    for (const name of [...needed].sort()) {
      try {
        if (artwork.get(managedGoboKey(name)!)) summary.unchanged.push(name);
        else if (content.files.has(name)) {
          summary.import.push(name);
          (changes.gobos ??= new Map()).set(name, content.files.get(name)!);
        } else {
          summary.missing.push(name);
          preview.warnings.push(say(`Image de gobo absente : ${name}`, `Missing gobo artwork: ${name}`));
        }
      } catch (error) { preview.errors.push(error instanceof Error ? error.message : String(error)); }
    }
    preview.gobos = summary;
  }
  for (const dir of changes.removeFolders) {
    const children = current.filter((item) => item.key.startsWith(dir + "/"));
    if (children.some((child) => !selected.some((row) => row.key === child.key && row.status === "removed"))) preview.errors.push(say(`Des éléments du dossier restent conservés : ${dir}`, `Contents of this folder are still retained: ${dir}`));
    for (const name of changes.deletes) if (name.startsWith(dir + "/")) changes.deletes.delete(name);
  }
  preview.errors.push(...conflictingFolders(changes));
  if (machine && (machineFiles.size || machineRemoved.length) && !preview.errors.length) {
    try {
      changes.machine = machine.prepare(machineFiles, machineRemoved);
      preview.warnings.push(...changes.machine.warnings);
    } catch (error) {
      preview.errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  return changes;
}

/** A removed folder is indivisible. No selected write or empty folder may recreate part of it. */
function conflictingFolders(changes: InstallChanges): string[] {
  if (!changes.removeFolders.size) return [];
  const removed = new Map(Array.from(changes.removeFolders, (name) => [foldedInstallPath(name), name]));
  const errors = new Set<string>();
  const inspect = (name: string): void => {
    for (let parent = name; parent !== "."; parent = path.posix.dirname(parent)) {
      const dir = removed.get(foldedInstallPath(parent));
      if (dir) {
        errors.add(say(`Suppression de ${dir} incompatible avec l’écriture de ${name}`, `Cannot remove ${dir} and write ${name}`));
        break;
      }
    }
  };
  for (const name of changes.writes.keys()) inspect(name);
  for (const name of changes.createFolders) inspect(name);
  return Array.from(errors);
}

function writeAtomic(full: string, bytes: Uint8Array): void {
  mkdirSync(path.dirname(full), { recursive: true });
  const tmp = full + ".install-" + randomUUID();
  try {
    writeFileSync(tmp, bytes, { flag: "wx", mode: 0o600 });
    renameSync(tmp, full);
  } finally { rmSync(tmp, { force: true }); }
}

/** A fresh, private pre-import copy is kept even after rollback. It is never part of the exportable history. */
export async function applyInstallChanges(root: string, items: readonly InstallItem[], snapshot: MachineSnapshot | undefined, changes: InstallChanges, reload: () => Promise<void>): Promise<string | undefined> {
  if (!changes.machine && !changes.gobos?.size && !changes.writes.size && !changes.deletes.size && !changes.createFolders.size && !changes.removeFolders.size) return;
  // Every definition writer (private or shared) also reserves the shared library. Put the marker
  // outside any venue folder the restore may rename. Keep it through machine rollback and reload.
  const restore = () => restoreUnderLock(root, items, snapshot, changes, reload);
  return withDefinitionLocks([path.join(root, "fixtures")], false, () => changes.machine?.withOutputReservation
    ? changes.machine.withOutputReservation(restore) : restore());
}

async function restoreUnderLock(root: string, items: readonly InstallItem[], snapshot: MachineSnapshot | undefined, changes: InstallChanges, reload: () => Promise<void>): Promise<string | undefined> {
  const conflicts = conflictingFolders(changes);
  if (conflicts.length) throw new Error(conflicts.join("\n"));
  const artwork = new GoboImageStore(root);
  const missing = new Map<string, Uint8Array>();
  for (const [name, bytes] of changes.gobos ?? []) {
    checkGoboBytes(name, bytes);
    if (!artwork.get(managedGoboKey(name)!)) missing.set(name, bytes);
  }
  if (!changes.machine && !missing.size && !changes.writes.size && !changes.deletes.size && !changes.createFolders.size && !changes.removeFolders.size) return;
  const backups = installPath(root, "backups");
  mkdirSync(backups, { recursive: true });
  const backup = mkdtempSync(path.join(backups, "install-"));
  const before = path.join(backup, "before");
  mkdirSync(before, { mode: 0o700 });
  for (const item of items) {
    if (item.kind === "show" || item.kind === "venue" || item.kind === "trash") mkdirSync(path.join(before, item.key), { recursive: true });
    for (const name of item.paths) {
      const target = path.join(before, name);
      mkdirSync(path.dirname(target), { recursive: true });
      const virtual = snapshot?.files.get(name);
      if (virtual) writeFileSync(target, virtual, { mode: 0o600 });
      else copyFileSync(installPath(root, name), target);
    }
    if (!item.unavailable && installDigest(item.paths, (name) => readFileSync(path.join(before, name))) !== item.digest) {
      throw new Error(say(`Élément modifié pendant la sauvegarde : ${item.key}`, `Item changed during backup: ${item.key}`));
    }
  }
  const priorArtwork = new Set(items.flatMap((item) => item.gobos ?? []));
  if (priorArtwork.size) mkdirSync(path.join(before, "gobos"), { mode: 0o700 });
  for (const name of priorArtwork) {
    const key = managedGoboKey(name);
    const image = key && artwork.get(key);
    if (!image) throw new Error(say(`Image modifiée pendant la sauvegarde : ${name}`, `Artwork changed during backup: ${name}`));
    writeFileSync(path.join(before, "gobos", `${image.id}.${image.format}`), image.bytes, { mode: 0o600 });
  }
  writeFileSync(path.join(backup, "inventory.json"), JSON.stringify(items), { mode: 0o600 });
  const touched = new Set<string>();
  const createdFolders = new Set<string>();
  const moved = new Map<string, string>();
  let machineApplied = false;
  const ensureParents = (name: string, mode?: number) => {
    const dir = installPath(root, name);
    if (!existsSync(dir)) {
      const parent = path.posix.dirname(name);
      if (parent !== ".") ensureParents(parent);
      mkdirSync(dir, { mode });
      createdFolders.add(name);
    }
  };
  try {
    if (missing.size) ensureParents("gobos", 0o700);
    for (const [name, bytes] of missing) {
      const key = managedGoboKey(name)!;
      artwork.put(bytes, () => touched.add(`gobos/${key.id}.${key.format}`));
    }
    for (const dir of changes.removeFolders) {
      const target = path.join(backup, "removed", dir);
      mkdirSync(path.dirname(target), { recursive: true });
      renameSync(installPath(root, dir), target);
      moved.set(dir, target);
    }
    for (const dir of changes.createFolders) ensureParents(dir);
    for (const [name, data] of changes.writes) {
      const full = installPath(root, name);
      ensureParents(path.posix.dirname(name));
      writeAtomic(full, data);
      touched.add(name);
    }
    for (const name of changes.deletes) {
      const full = installPath(root, name);
      rmSync(full);
      touched.add(name);
    }
    if (changes.machine) {
      await changes.machine.apply();
      machineApplied = true;
    }
    await reload();
    return path.relative(root, backup).split(path.sep).join("/");
  } catch (error) {
    const failures: unknown[] = [];
    const attempt = (work: () => void): void => { try { work(); } catch (child) { failures.push(child); } };
    for (const name of touched) attempt(() => {
      const saved = path.join(before, name);
      const dest = installPath(root, name);
      if (lstatSync(saved, { throwIfNoEntry: false })?.isFile()) copyFileSync(saved, dest);
      else rmSync(dest, { force: true });
    });
    for (const dir of Array.from(createdFolders).reverse()) attempt(() => rmdirSync(installPath(root, dir)));
    // Keep the complete moved folder, including files outside the transferable inventory, if any rollback step fails.
    for (const [dir, saved] of Array.from(moved).reverse()) attempt(() => {
      const dest = installPath(root, dir);
      if (existsSync(dest)) throw new Error(say(`Dossier déjà recréé : ${dir}`, `Folder already recreated: ${dir}`));
      cpSync(saved, dest, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true, preserveTimestamps: true });
    });
    try { if (machineApplied) await changes.machine?.rollback(); } catch (child) { failures.push(child); }
    try { await reload(); } catch (child) { failures.push(child); }
    if (failures.length) throw new AggregateError([error].concat(failures), say(`Restauration interrompue, copie disponible dans ${backup}`, `Restore interrupted, backup available in ${backup}`));
    throw error;
  }
}
