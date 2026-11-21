import type { GoboRestoreSummary } from "./archive-gobos.js";
import { canRemoveInstallItem, defaultInstallItem } from "./install-wire.js";
export { defaultInstallItem } from "./install-wire.js";
import { z } from "zod";
import { say } from "../../../core/lang.js";
import { foldedInstallPath, InstallKindSchema, type InstallContent, type InstallItem } from "./install-archive.js";
import { ShowSettingsSchema } from "../show/model.js";
import { archiveSubLookErrors } from "./archive-sub-looks.js";
import { ID_RE } from "./store.js";

export const InstallOptionsSchema = z.object({
  selected: z.array(z.string()).optional(), mode: z.enum(["merge", "replace"]).default("merge"),
  replaceKinds: z.array(InstallKindSchema).default([]), copies: z.array(z.string()).default([]),
  importSecrets: z.boolean().default(false), password: z.string().max(1024).optional(),
});
export type InstallOptions = z.infer<typeof InstallOptionsSchema>;
export interface InstallRow { key: string; target: string; status: "new" | "identical" | "different" | "removed"; selected: boolean }
export interface InstallPreview { items: InstallItem[]; rows: InstallRow[]; warnings: string[]; errors: string[]; encrypted: boolean; gobos?: GoboRestoreSummary }

function copyKey(key: string, reserved: Set<string>): string {
  const [group, id] = key.split("/");
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? "-copy" : "-copy-" + n;
    const next = group + "/" + id.slice(0, 64 - suffix.length) + suffix;
    if (!reserved.has(next)) { reserved.add(next); return next; }
  }
}

/** Plan against the destination afresh, including its currently open show. Only checked missing rows can be removed. */
export function planInstall(content: InstallContent, current: readonly InstallItem[], options: InstallOptions, open: {show:string; venue:string}): InstallPreview {
  const incoming = new Map(content.manifest.items.map((item) => [item.key, item]));
  const existing = new Map(current.map((item) => [item.key, item]));
  const selected = options.selected && new Set(options.selected);
  const copies = new Set(options.copies);
  const warnings: string[] = [];
  const errors: string[] = [];
  const reserved = new Set(Array.from(existing.keys()).concat(Array.from(incoming.keys())));
  const rows: InstallRow[] = [];
  const items = content.manifest.items.slice();
  for (const key of selected ?? []) if (!reserved.has(key)) errors.push(say(`Élément inconnu : ${key}`, `Unknown item: ${key}`));
  for (const item of content.manifest.items) {
    const previous = existing.get(item.key);
    const previousGobos = new Set(previous?.gobos);
    const same = previous && item.digest === previous.digest && !item.gobos?.some((ref) => !previousGobos.has(ref));
    const status = !previous ? "new" : same ? "identical" : "different";
    const checked = (selected?.has(item.key) ?? (item.kind === "secret" ? options.importSecrets : defaultInstallItem(item))) && (item.kind !== "secret" || options.importSecrets);
    const copy = checked && copies.has(item.key);
    if (copy && !(options.mode === "merge" && status === "different" && (item.kind === "show" || item.kind === "venue"))) errors.push(say(`Copie impossible : ${item.key}`, `Cannot import as a copy: ${item.key}`));
    rows.push({ key: item.key, status, target: copy ? copyKey(item.key, reserved) : item.key, selected: checked && status !== "identical" });
  }
  for (const item of current) {
    if (!canRemoveInstallItem(item)) continue;
    if (incoming.has(item.key) || options.mode !== "replace" || !options.replaceKinds.includes(item.kind) || (item.kind === "secret" && !options.importSecrets)) continue;
    const chosen = selected?.has(item.key) ?? true;
    items.push(item);
    rows.push({ key: item.key, target: item.key, status: "removed", selected: chosen });
  }
  const copiedVenues = new Map(rows.filter((row) => row.key.startsWith("venues/") && row.target !== row.key).map((row) => [row.key, row.target]));
  for (const row of rows) {
    const item = incoming.get(row.key);
    if (!item) continue;
    if (item.kind === "definition") {
      const venue = item.key.split("/").slice(0, 2).join("/");
      const copiedVenue = copiedVenues.get(venue);
      if (copiedVenue && (selected?.has(item.key) ?? defaultInstallItem(item))) {
        row.target = copiedVenue + row.key.slice(venue.length);
        row.status = "new";
        row.selected = true;
      }
    }
    if (item.kind === "show" && row.status === "identical" && selected?.has(row.key) !== false && item.dependencies.some((dependency) => copiedVenues.has(dependency))) {
      row.status = "different";
      row.selected = true;
    }
  }
  const active = rows.filter((row) => row.selected);
  const available = new Set(existing.keys());
  const removedVenues: string[] = [];
  for (const row of active) {
    if (row.status === "removed") {
      available.delete(row.key);
      if (existing.get(row.key)?.kind === "venue") removedVenues.push(row.key);
      if (row.key === "venues/" + open.venue) errors.push(say("Le lieu ouvert doit être conservé", "The open venue must be retained"));
    } else available.add(row.target);
    if (row.status === "removed" && row.key === "shows/" + open.show) errors.push(say("Le show ouvert doit être conservé", "The open show must be retained"));
  }
  const localNames = new Map<string,string>();
  for (const item of current) {
    localNames.set(foldedInstallPath(item.key), item.key);
    for (const name of item.paths) localNames.set(foldedInstallPath(name), name);
  }
  for (const row of active) {
    if (row.status === "removed") continue;
    const item = incoming.get(row.key)!;
    const targetNames = item.paths.map((name) => row.target + name.slice(row.key.length));
    targetNames.push(row.target);
    for (const name of targetNames) {
      const local = localNames.get(foldedInstallPath(name));
      if (local && local !== name) errors.push(say(`Noms de fichiers ambigus : ${local} / ${name}`, `Ambiguous file names: ${local} / ${name}`));
    }
  }
  const changedKeys = new Set(active.map((row) => row.target));
  for (const row of active) {
    if (row.status === "removed") continue;
    const item = incoming.get(row.key)!;
    for (const dep of item.dependencies) if (!available.has(copiedVenues.get(dep) ?? dep)) warnings.push(say(`${item.label} dépend de ${dep}`, `${item.label} depends on ${dep}`));
    if (item.kind === "show") {
      const files = item.paths.flatMap((name) => {
        const bytes = content.files.get(name);
        return bytes ? [[name.slice(item.key.length + 1), bytes] as const] : [];
      });
      for (const error of archiveSubLookErrors(files)) errors.push(`${item.label} — ${error}`);
      const manifest = content.files.get(item.key + "/show.json");
      const settings = ShowSettingsSchema.parse(manifest ? JSON.parse(Buffer.from(manifest).toString("utf8")) : {});
      const venue = "venues/" + settings.venue;
      const targetVenue = copiedVenues.get(venue) ?? venue;
      if (!ID_RE.test(settings.venue) || !available.has(targetVenue)) errors.push(say(`Lieu manquant pour ${item.label} : ${settings.venue}`, `Missing venue for ${item.label}: ${settings.venue}`));
      else if (existing.get(targetVenue)?.unavailable && !changedKeys.has(targetVenue)) errors.push(say(`Lieu illisible pour ${item.label} : ${settings.venue}`, `Unreadable venue for ${item.label}: ${settings.venue}`));
    }
    if (item.kind === "secret" && content.manifest.encrypted && !options.password) errors.push(say("Le mot de passe des secrets est requis", "The secrets password is required"));
    if (item.kind === "venue" && existing.has(row.target)) {
      const shared = current.filter((other) => other.kind === "show" && other.dependencies.includes(row.target) && !changedKeys.has(other.key));
      if (shared.length) warnings.push(say(`Lieu également utilisé par : ${shared.map((s) => s.label).join(", ")}`, `Venue also used by: ${shared.map((s) => s.label).join(", ")}`));
    }
  }
  for (const item of current) if (item.kind === "show" && !changedKeys.has(item.key)) {
    const venues = item.dependencies.filter((dep) => dep.startsWith("venues/"));
    if (item.unavailable && !venues.length && removedVenues.length) {
      errors.push(say(`Lieu illisible pour ${item.label}, suppression impossible : ${removedVenues.join(", ")}`, `Unknown venue for ${item.label}, cannot remove: ${removedVenues.join(", ")}`));
    }
    for (const venue of venues) {
      if (existing.has(venue) && !available.has(venue)) errors.push(say(`Lieu encore utilisé par ${item.label} : ${venue}`, `Venue still used by ${item.label}: ${venue}`));
    }
  }
  return { items, rows, warnings: Array.from(new Set(warnings)), errors: Array.from(new Set(errors)), encrypted: content.manifest.encrypted };
}
