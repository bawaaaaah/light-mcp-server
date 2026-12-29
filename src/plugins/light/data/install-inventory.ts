import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { decodeDefinition } from "../venue/definition-files.js";
import { managedGoboKey } from "../venue/gobo-reference.js";
import { GoboImageStore } from "../venue/gobo-image-store.js";
import { managedArtworkReferences } from "./archive-gobos.js";
import { parseQxf } from "../venue/qxf-import.js";
import type { z } from "zod";
import { say } from "../../../core/lang.js";
import { patchModels, resolveModels } from "./archive-fixtures.js";
import { checkInstallSize, installDigest, installOwner, portableInstallPath, validateInstallTrash, type InstallItem } from "./install-archive.js";
import { ID_RE } from "./store.js";
import { ShowSettingsSchema, LookSchema } from "../show/model.js";
import { ColourPresetSchema, citedColours, favoritesInOrder, stackColours } from "../show/colour-presets.js";
import { MappingSchema } from "../midi/mapping.js";
import { SongSchema } from "../songs/songs.js";
import { IntentionSchema, refKey, stackIntentions } from "../knowledge/intentions.js";
import { loadKnowledgeLayers } from "../knowledge/knowledge.js";
import { intentionUsesByKey } from "../show/references.js";

/** Check every existing ancestor, also before a write: a link must never redirect an archive operation. */
export function installPath(root: string, name: string): string {
  if (!portableInstallPath(name)) throw new Error(say(`Chemin interdit : ${name}`, `Forbidden path: ${name}`));
  let full = root;
  for (const part of name.split("/")) {
    full = path.join(full, part);
    if (lstatSync(full, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(say(`Lien symbolique : ${name}`, `Symbolic link: ${name}`));
  }
  return full;
}

export function readInstallFile(root: string, name: string): Buffer {
  const asset = managedGoboKey(name);
  if (asset) {
    const image = new GoboImageStore(root).get(asset);
    if (!image) throw new Error(say(`Image de gobo absente : ${name}`, `Missing gobo artwork: ${name}`));
    return image.bytes;
  }
  const full = installPath(root, name);
  const stat = lstatSync(full);
  if (!stat.isFile()) throw new Error(say(`Fichier attendu : ${name}`, `Expected a file: ${name}`));
  checkInstallSize(name, stat.size);
  return readFileSync(full);
}

/** Walk only installation folders; the live state, journal, config and generated exports are never file leaves. */
export function inventoryInstallFiles(root: string, artworkSelection?: ReadonlySet<string>): InstallItem[] {
  const items = new Map<string, InstallItem>();
  const store = new GoboImageStore(root);
  const available = new Map<string, boolean>();
  const read = (name: string) => readInstallFile(root, name);
  const itemFor = (key: string, kind: InstallItem["kind"]) => {
    let item = items.get(key);
    if (!item) {
      item = { key, kind, label: path.posix.basename(key), paths: [], dependencies: [], digest: "" };
      items.set(key, item);
    }
    return item;
  };
  const walk = (dir: string): void => {
    const full = path.join(root, dir);
    if (!lstatSync(full, { throwIfNoEntry: false })?.isDirectory()) return;
    const [base, id] = dir.split("/");
    if ((base === "shows" || base === "venues") && id && dir.split("/").length === 2 && ID_RE.test(id)) itemFor(dir, base === "shows" ? "show" : "venue");
    for (const entry of readdirSync(full, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const name = dir + "/" + entry.name;
      if (!portableInstallPath(name)) continue;
      if (entry.isDirectory()) {
        if (dir === "backups" && !["shows", "venues", "private", "deleted", "deleted-venues", "deleted-definitions", "shared-definitions", "deleted-history", "deleted-venue-history"].includes(entry.name) && !entry.name.startsWith("restore-")) continue;
        walk(name);
      } else if (entry.isFile()) {
        const owner = installOwner(name);
        if (owner) itemFor(owner.key, owner.kind).paths.push(name);
      }
    }
  };
  for (const dir of ["shows", "venues", "fixtures", "private", "imports", "backups"]) walk(dir);
  const json = (name: string): unknown => JSON.parse(read(name).toString("utf8"));
  const collection = <T>(names: readonly string[], prefix: string, schema: z.ZodType<T>): T[] => names.filter((name) => name.startsWith(prefix + "/")).map((name) => schema.parse(json(name)));
  const list = Array.from(items.values());
  const unavailable = (item: InstallItem) => {
    item.unavailable = say(`Fichier illisible ou trop volumineux : ${item.key}`, `Unreadable or oversized file: ${item.key}`);
    item.digest ||= createHash("sha256").update("unavailable:" + item.key).digest("hex");
  };
  const personal = list.filter((item) => item.kind === "intention").flatMap((item) => {
    try {
      const intention = IntentionSchema.parse(json(item.key));
      item.label = intention.label ?? intention.id;
      return [intention];
    } catch {
      unavailable(item);
      return [];
    }
  });
  // a show is listed by its name (its folder is only an id); a show.json that does not read keeps the id
  for (const item of list.filter((x) => x.kind === "show")) {
    try {
      const name = ShowSettingsSchema.parse(json(`${item.key}/show.json`)).name;
      if (name) item.label = name;
    } catch {
      /* the id stays */
    }
  }
  const colours = list.filter((item) => item.kind === "colour").flatMap((item) => {
    try {
      const colour = ColourPresetSchema.parse(json(item.key));
      item.label = colour.name;
      return [colour];
    } catch {
      unavailable(item);
      return [];
    }
  });
  const knowledge = items.get("private/knowledge.json");
  const layers = (() => {
    if (knowledge) {
      try {
        const full = installPath(root, knowledge.key);
        checkInstallSize(knowledge.key, lstatSync(full).size);
        return loadKnowledgeLayers(full);
      } catch { unavailable(knowledge); }
    }
    return loadKnowledgeLayers();
  })();
  for (const item of list) {
    if (item.unavailable) continue;
    try {
      // A broken look or song must not hide the venue that a retained show still uses.
      if (item.kind === "show") {
        const manifest = item.key + "/show.json";
        const present = lstatSync(path.join(root, manifest), { throwIfNoEntry: false });
        const settings = ShowSettingsSchema.parse(present ? json(manifest) : {});
        if (!ID_RE.test(settings.venue)) throw new Error(say(`Lieu invalide : ${settings.venue}`, `Invalid venue: ${settings.venue}`));
        item.label = settings.name || item.label;
        item.dependencies = ["venues/" + settings.venue];
      }
      const definitionBytes = item.kind === "definition" ? read(item.key) : undefined;
      item.digest = installDigest(item.paths, definitionBytes ? () => definitionBytes : read);
      if (item.kind === "trash") {
        validateInstallTrash(item, read);
      } else if (definitionBytes) {
        try {
          const model = parseQxf(decodeDefinition(definitionBytes).text);
          item.manufacturer = model.manufacturer;
          item.label = model.model || item.label;
        } catch { /* Keep an unreadable local definition transferable under its original name. */ }
        if (artworkSelection && !artworkSelection.has(item.key)) continue;
        const refs = managedArtworkReferences([definitionBytes], true);
        const gobos = Array.from(refs).filter((ref) => {
          if (!available.has(ref)) available.set(ref, Boolean(store.get(managedGoboKey(ref)!)));
          return available.get(ref);
        }).sort();
        if (gobos.length) item.gobos = gobos;
      } else if (item.kind === "show") {
        const prefix = item.key + "/";
        const deps = new Set(item.dependencies);
        const own = collection(item.paths, prefix + "intentions", IntentionSchema);
        const stack = stackIntentions(layers, personal, own);
        const songs = collection(item.paths, prefix + "songs", SongSchema);
        const looks = collection(item.paths, prefix + "looks", LookSchema);
        for (const id of intentionUsesByKey({ songs, looks }, refKey(stack)).keys()) {
          const origin = stack.get(id)?.origin;
          if (origin === "personal") deps.add("private/intentions/" + id + ".json");
          if (origin === "private") deps.add("private/knowledge.json");
        }
        const palette = stackColours(colours, collection(item.paths, prefix + "colours", ColourPresetSchema));
        const mappings = collection(item.paths, prefix + "mappings", MappingSchema);
        for (const id of citedColours({ songs, mappings, favorites: favoritesInOrder(palette.values()).map((p) => p.id) })) {
          if (palette.get(id)?.origin === "personal") deps.add("private/colours/" + id + ".json");
        }
        item.dependencies = Array.from(deps);
      } else if (item.kind === "venue") {
        const models = patchModels(Object.fromEntries(item.paths.filter((name) => /\/(aliases|fixtures)\/[^/]+\.json$/.test(name)).map((name) => [name.slice(item.key.length + 1), read(name)])));
        if (models.length) {
          const shared = list.filter((entry) => entry.kind === "definition" && entry.key.startsWith("fixtures/"));
          const own = list.filter((entry) => entry.kind === "definition" && entry.key.startsWith(item.key + "/"));
          const definitions = own.concat(shared).map((entry) => installPath(root, entry.key));
          const used = resolveModels([], models, definitions);
          item.dependencies = Array.from(new Set(used.flatMap((definition) => definition ? [path.relative(root, definition.full).split(path.sep).join("/")] : [])));
        }
      }
    } catch {
      unavailable(item);
    }
  }
  return list;
}
