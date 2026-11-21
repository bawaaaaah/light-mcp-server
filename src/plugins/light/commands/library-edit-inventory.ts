/** Read strict transaction inputs without mutating an open store or flushing its live values. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { ZodType } from "zod";
import { say } from "../../../core/lang.js";
import { ID_RE, stableStringify } from "../data/store.js";
import { unreadableWhy } from "../data/show-folders.js";
import { ChannelFaderSchema, checkRawSteps, LookSchema, SnapshotSchema } from "../show/model.js";
import type { ShowRuntime } from "../show/runtime.js";
import { AliasSchema } from "../venue/aliases.js";
import { ModelOverridesSchema } from "../venue/overrides.js";
import { CanvasSchema, PatchedFixtureSchema, type Venue } from "../venue/venue.js";
import type { DefinitionShow } from "./library-edit-migration.js";

import { DashboardSchema } from "../dashboards/dashboards.js";
import { MappingSchema } from "../midi/mapping.js";
import { SongSchema } from "../songs/songs.js";
import { usesOf } from "../show/references.js";

const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);

/** A transaction addresses an entity by its id: a misplaced or duplicate id cannot be migrated safely. */
function inventory<T extends { id: string }>(root: string, name: string, schema: ZodType<T>, check?: (item: T) => void): T[] {
  const dir = path.join(root, name);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".json")).map((file) => {
    try {
      const item = schema.parse(JSON.parse(readFileSync(path.join(dir, file), "utf8")));
      if (!ID_RE.test(item.id) || file !== item.id + ".json") throw new Error(say("Identifiant différent du fichier.", "Entity ID differs from its file."));
      check?.(item);
      return item;
    } catch (error) {
      throw new Error(name + "/" + file + " — " + unreadableWhy(error), { cause: error });
    }
  }).sort(byId);
}

function checkLiveMatches(collection: string, disk: unknown, live: unknown): void {
  if (stableStringify(disk) !== stableStringify(live)) throw new Error(say(
    `La collection ${collection} sur disque diffère de celle du serveur. Rechargez-la avant de modifier la définition.`,
    `The ${collection} collection on disk differs from the running server. Reload it before editing the definition.`,
  ));
}

/** Corrections depend on the saved fixture, its alias and its model’s overrides. */
export function checkFixtureCollections(venue: Venue): void {
  const root = venue.store.root;
  checkLiveMatches("fixtures", inventory(root, "fixtures", PatchedFixtureSchema), venue.fixtures.list().sort(byId));
  checkLiveMatches("aliases", inventory(root, "aliases", AliasSchema), venue.aliases.list().sort(byId));
  checkLiveMatches("models", inventory(root, "models", ModelOverridesSchema), venue.models.list().sort(byId));
}

export function checkMigrationVenue(runtime: ShowRuntime): void {
  const { venue } = runtime;
  checkFixtureCollections(venue);
  checkLiveMatches("canvases", inventory(venue.store.root, "canvases", CanvasSchema), venue.canvases.list().sort(byId));
}

export function readMigrationShow(root: string, show: { id: string; name: string }, live?: ShowRuntime): DefinitionShow {
  const looks = inventory(root, "looks", LookSchema, (look) => {
    if (look.channels) checkRawSteps(look.channels);
  });
  const faders = inventory(root, "faders", ChannelFaderSchema);
  if (!live) return { ...show, looks, faders };
  checkLiveMatches("looks", looks, live.looks.list().sort(byId));
  const liveFaders = live.faders.list().sort(byId);
  const persisted = faders.map((f) => {
    const current = live.faders.get(f.id);
    return current && live.faders.hasPendingLive(f.id) ? { ...f, level: current.level } : f;
  });
  checkLiveMatches("faders", persisted, liveFaders);
  return { ...show, looks, faders: liveFaders };
}


/** Only collections that can refer to a fader are read, once per affected show. */
export function usersOfRemovedFaders(root: string, live?: ShowRuntime): (id: string) => string[] {
  const list = <T extends { id: string }>(name: string, schema: ZodType<T>) => {
    const rows = inventory(root, name, schema);
    if (live) checkLiveMatches(name, rows, live.store.collection(name, schema).list().sort(byId));
    return rows;
  };
  const parts = {
    groups: [], faders: [], looks: [], mappings: list("mappings", MappingSchema), dashboards: list("dashboards", DashboardSchema),
    snapshots: list("snapshots", SnapshotSchema), songs: list("songs", SongSchema),
  };
  return id => usesOf("fader", id, parts);
}
