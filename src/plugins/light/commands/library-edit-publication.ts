/** Publish one already-confirmed definition remap under the library's writer lock. */
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import path from "node:path";
import type { ZodType } from "zod";
import { MAX_MIGRATION_BYTES, MAX_MIGRATION_MEMBERS, definitionMemberFile, publishMigrationFiles, readMigrationFile, readMigrationImage, type MigrationFile } from "../data/definition-migration-journal.js";
import { readExactJson, isRawJson } from "../data/exact-json.js";
import { say } from "../../../core/lang.js";
import { migratedPatch } from "./library-edit-impact.js";
import { usersOfRemovedFaders } from "./library-edit-inventory.js";
import { ID_RE, stableStringify, type Collection } from "../data/store.js";
import { ChannelFaderSchema, LookSchema } from "../show/model.js";
import type { ShowRuntime } from "../show/runtime.js";
import { decodeDefinition } from "../venue/definition-files.js";
import { resolvesInVenue, writeWhole } from "../venue/library.js";
import { parseQxf } from "../venue/qxf-import.js";
import { planFixtureReferences, type Remap } from "../venue/mode-change.js";
import { CanvasSchema, PatchedFixtureSchema, type PatchedFixture } from "../venue/venue.js";
import { ModelOverridesSchema, type ModelOverrides } from "../venue/overrides.js";
import { referenceBindings } from "./library-edit-bindings.js";
import { faderImages, lookImages, canvasImages, type ReferenceImages, type RetainedRows } from "./library-edit-reference-images.js";
import type { DefinitionMigrationWrites, Replacement } from "./library-edit-migration.js";

interface Publication {
  dataRoot: string;
  runtime: ShowRuntime;
  writes: DefinitionMigrationWrites;
  remaps: ReadonlyMap<string, Remap>;
  inverse: ReadonlyMap<string, Remap>;
  /** The definition written: `before` null creates it (« Copie pour ce lieu »), `replaces` naming the shared file
   * its fixtures read until then. */
  qxf: { target: string; before: Buffer | null; after: Buffer; replaces?: string };
  /** Venue settings carried over with the definition: the open venue's (live) and, for a shared file, other venues'. */
  corrections?: readonly CorrectionGroup[];
  allowLosses?: boolean;
  restore?: ReadonlyMap<string, MigrationFile>;
  at?: Date;
  assertSource(): void;
}

/** A venue's model or fixture record, as the corrections write them. */
const correctionRecord = (file: string): boolean => {
  const [scope, , collection] = file.split("/");
  return scope === "venues" && (collection === "models" || collection === "fixtures");
};

export type CorrectionGroup = { dir: string; live: boolean } & (
  { kind: "models"; changes: Replacement<ModelOverrides>[] } | { kind: "fixtures"; changes: Replacement<PatchedFixture>[] });

/** Change only the known fields that moved. Schema defaults and unrecognised legacy metadata
 * stay as written, including fields of individual targets. Lossless remaps keep array order. */
function patchPersisted(raw: unknown, before: unknown, after: unknown, align?: RetainedRows): unknown {
  if (stableStringify(before) === stableStringify(after)) return raw;
  if (raw === undefined) return after;
  if (Array.isArray(before)) {
    const rows = align?.get(before);
    if (!Array.isArray(after) || !Array.isArray(raw) || raw.length !== before.length || after.length !== (rows?.length ?? before.length)) {
      throw new Error("Cannot preserve legacy data across an array shape change");
    }
    return after.map((next, i) => {
      const source = rows?.[i] ?? i;
      return patchPersisted(raw[source], before[source], next, align);
    });
  }
  if (before !== null && typeof before === "object") {
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || !after || typeof after !== "object" || Array.isArray(after)) {
      throw new Error("Cannot preserve legacy data across an object shape change");
    }
    const fields = new Map(Object.entries(raw));
    const old = new Map(Object.entries(before));
    for (const key of old.keys()) if (!Object.hasOwn(after, key)) fields.delete(key);
    for (const [key, next] of Object.entries(after)) {
      if (stableStringify(old.get(key)) !== stableStringify(next)) fields.set(key, patchPersisted(fields.get(key), old.get(key), next, align));
    }
    return Object.fromEntries(fields);
  }
  if (raw !== null && typeof raw === "object" && !isRawJson(raw)) throw new Error("Cannot replace a legacy structure");
  return after;
}

export interface MigrationRestoreReview {
  members: number;
  restored: string[];
  remapped: string[];
  /** Venue corrections the receipt wrote that stay as they are: their model or fixture no longer reads the restored file. */
  kept: string[];
}

interface PreparedPublication {
  receiptReview?: MigrationRestoreReview;
  sourceRevision?: string;
  publish(write?: typeof writeWhole): string | undefined;
}

function conflict(file: string): never {
  throw new Error(say(`Conflit de migration : vérifiez l’état actuel de ${file}.`, `Migration conflict: review the current state of ${file}.`));
}

export function prepareDefinitionMigration(input: Publication): PreparedPublication {
  const { dataRoot, runtime, writes, remaps, qxf } = input;
  const { venue } = runtime;
  runtime.store.assertAvailable();
  const activeShow = path.basename(runtime.store.root);
  const venueId = path.basename(venue.store.root);
  const venueRoot = path.posix.join("venues", venueId);
  // A shared library file migrates the open venue only, whose history keeps the receipt.
  const directory = path.dirname(path.resolve(qxf.target));
  const folder = directory === path.resolve(dataRoot, "fixtures") ? "shared" : "venue";
  if (path.resolve(dataRoot, venueRoot) !== path.resolve(venue.store.root) ||
      path.resolve(dataRoot, "shows", activeShow) !== path.resolve(runtime.store.root) ||
      (folder === "venue" && directory !== path.resolve(venue.store.root, "fixture-definitions"))) {
    throw new Error("Definition migration outside the active venue or show");
  }
  const definition = parseQxf(decodeDefinition(qxf.after).text);
  for (const { before, after } of writes.fixtures) {
    // The venue corrections carried over for that fixture ride in the same write: only its overrides may differ.
    const { overrides: _planned, ...changed } = migratedPatch(before, definition, after.mode);
    const { overrides: _carried, ...written } = after;
    if (stableStringify(changed) !== stableStringify(written) || definition.modes.filter(mode => mode.name === after.mode).length !== 1) {
      throw new Error("Invalid fixture mode migration: " + before.id);
    }
  }
  const corrections = input.corrections ?? [];
  const count = 1 + corrections.reduce((n, group) => n + group.changes.length, 0) + writes.fixtures.length + writes.canvases.length + writes.shows.reduce((n, show) => n + show.looks.length + show.faders.length + show.emptied.length, 0);
  if (count > MAX_MIGRATION_MEMBERS) throw new Error("Definition migration exceeds recovery limit");
  if (qxf.before === null && (folder !== "venue" || !qxf.replaces || input.restore)) throw new Error("Definition creation outside a copy for this venue");
  let size = (qxf.before?.length ?? 0) + qxf.after.length;
  const files: MigrationFile[] = [{ file: definitionMemberFile(folder, venueId, path.basename(qxf.target)), before: qxf.before, after: qxf.after,
    ...(qxf.before === null && { mode: 0o644 }) }];
  const addFile = (member: MigrationFile) => {
    size += (member.before?.length ?? 0) + (member.after?.length ?? 0);
    if (size > MAX_MIGRATION_BYTES || files.length >= MAX_MIGRATION_MEMBERS) throw new Error("Definition migration exceeds recovery limit");
    files.push(member);
  };
  const bindings = referenceBindings(venue, writes.fixtures, qxf, definition);
  const restored = new Set<string>();
  const kept: string[] = [];
  const remapped: string[] = [];
  const adopt: (() => void)[] = [];
  const historical = [...input.restore?.values() ?? []].filter(member => member.exact);
  const byCollection = new Map<string, MigrationFile[]>();
  for (const member of historical) {
    const collection = path.posix.dirname(member.file);
    const entries = byCollection.get(collection);
    if (entries) entries.push(member);
    else byCollection.set(collection, [member]);
  }

  if (historical.length) {
    const source = input.restore?.get(files[0]!.file);
    if (!qxf.before || !source?.after?.equals(qxf.before) || !source.before?.equals(qxf.after)) conflict(files[0]!.file);
  }
  const exactLooks = new Set<string>();
  const exactCanvases = new Set<string>();
  const changedShow = writes.shows.find(show => show.id === activeShow);
  const accept = <T extends { id: string }>(dir: string, changes: readonly Replacement<T>[], schema: ZodType<T>, live?: Collection<T>,
    persisted?: (disk: T, current: T) => T, losses?: ReadonlySet<string>, project?: ReferenceImages<T>) => {
    for (const change of changes) {
      const before = schema.parse(change.before);
      const after = schema.parse(change.after);
      if (!ID_RE.test(before.id) || after.id !== before.id) throw new Error("Invalid definition migration entity id");
      const file = dir + "/" + before.id + ".json";
      if (input.restore?.get(file)?.exact) continue; // restored verbatim after checking the current patch
      const bytes = readMigrationFile(dataRoot, file);
      const exact = losses?.has(before.id);
      if (exact && (!input.allowLosses || live?.hasPendingLive(before.id))) conflict(file);
      const text = bytes.toString("utf8");
      const disk = schema.parse(JSON.parse(text));
      const comparable = persisted && live?.hasPendingLive(before.id) ? persisted(disk, before) : disk;
      if (stableStringify(comparable) !== stableStringify(before) || (live && stableStringify(live.get(before.id)) !== stableStringify(before))) {
        throw new Error("Definition migration entity changed: " + file);
      }
      const patched = patchPersisted(readExactJson(text), disk, after, exact ? project?.rows(disk, remaps) : undefined);
      const encoded = JSON.stringify(patched, null, 2) + "\n";
      if (stableStringify(schema.parse(JSON.parse(encoded))) !== stableStringify(after)) throw new Error("Cannot safely migrate legacy entity: " + file);
      let next: Buffer = Buffer.from(encoded);
      let adopted = after;
      if (input.restore) {
        const prior = input.restore.get(file);
        // A current fader level can differ from the one that was on disk before the
        // migration. Only restore original bytes when they implement today's reviewed plan.
        if (prior?.after?.equals(bytes) && prior.before && stableStringify(schema.parse(JSON.parse(prior.before.toString("utf8")))) === stableStringify(after)) {
          next = prior.before;
          restored.add(file);
        } else if (prior?.after?.equals(bytes) && prior.before && correctionRecord(file)) {
          // A venue correction untouched since: its exact earlier state, a wheel key dropped then included.
          next = prior.before;
          adopted = schema.parse(JSON.parse(prior.before.toString("utf8")));
          restored.add(file);
        } else {
          remapped.push(file);
        }
      }
      if (exact && !project) throw new Error("Missing reference codec: " + file);
      addFile({ file, before: bytes, after: next, ...(exact && project && {
        exact: true, bindings: bindings(file, [...project.fixtures(before), ...project.fixtures(after)]),
      }) });
      if (live) adopt.push(() => live.adoptPersisted(adopted));
    }
  };
  const acceptHistorical = <T extends { id: string }>(dir: string, codec: ReferenceImages<T>, live?: Collection<T>) => {
    for (const prior of byCollection.get(dir) ?? []) {
      const { file, before, after } = prior;
      if (before === null || after === null) continue; // handled with the empty faders
      if (!readMigrationImage(dataRoot, file)?.equals(after)) conflict(file);
      const desired = codec.schema.parse(JSON.parse(before.toString("utf8")));
      const current = codec.schema.parse(JSON.parse(after.toString("utf8")));
      if (file !== dir + "/" + desired.id + ".json" || current.id !== desired.id || live?.hasPendingLive(desired.id) ||
          (live && stableStringify(live.get(desired.id)) !== stableStringify(current))) conflict(file);
      const pinned = bindings(file, [...codec.fixtures(desired), ...codec.fixtures(current)], prior);
      // Undo or redo must also reproduce the exact same retained targets and values.
      if (stableStringify(codec.project(desired, input.inverse)) !== stableStringify(current) &&
          stableStringify(codec.project(current, remaps)) !== stableStringify(desired)) conflict(file);
      addFile({ file, before: after, after: before, exact: true, bindings: pinned });
      restored.add(file);
      if (live) adopt.push(() => live.adoptPersisted(desired));
    }
  };
  if (new Set(writes.shows.map(show => show.id)).size !== writes.shows.length) throw new Error("Duplicate definition migration show");
  for (const show of writes.shows) {
    if (!ID_RE.test(show.id)) throw new Error("Invalid migration show id");
    const live = show === changedShow ? runtime : undefined;
    const dir = "shows/" + show.id;
    const planned = planFixtureReferences(remaps, {
      looks: show.looks.map(item => item.before), faders: [...show.faders.map(item => item.before), ...show.emptied], canvases: [],
    });
    const lost = planned.carried.filter(row => row.fate === "lost");
    if (lost.some(row => !input.allowLosses || row.why !== "absent")) throw new Error("Lossy definition migration is unavailable");
    if (stableStringify(planned.emptied) !== stableStringify(show.emptied)) throw new Error("Inconsistent emptied faders");
    if (stableStringify(planned.looks) !== stableStringify(show.looks.map(row => row.after)) ||
        stableStringify(planned.faders) !== stableStringify(show.faders.map(row => row.after))) throw new Error("Inconsistent show definition migration");
    if (live) {
      const affected = new Set(lost.filter(row => row.kind === "fader").map(row => row.id));
      for (const member of byCollection.get(dir + "/faders") ?? []) affected.add(path.basename(member.file, ".json"));
      for (const id of affected) {
        const fader = live.faders.get(id);
        if (fader && live.faderHasUnstoredLevel(fader)) throw new Error(say(
          `Fader « ${fader.name} » (${dir}/faders/${id}.json) : attendez la fin du lissage et de l’enregistrement du niveau.`,
          `Fader “${fader.name}” (${dir}/faders/${id}.json): wait for its level to settle and be saved.`,
        ));
      }
    }
    const lostLooks = new Set(lost.filter(row => row.kind === "look").map(row => row.id));
    if (live) for (const id of lostLooks) exactLooks.add(id);
    accept(dir + "/looks", show.looks, LookSchema, live?.looks, undefined, lostLooks, lookImages);
    acceptHistorical(dir + "/looks", lookImages, live?.looks);
    accept(dir + "/faders", show.faders, ChannelFaderSchema, live?.faders, (disk, current) => ({ ...disk, level: current.level }),
      new Set(lost.filter(row => row.kind === "fader").map(row => row.id)), faderImages);
    acceptHistorical(dir + "/faders", faderImages, live?.faders);
    const users = show.emptied.length ? usersOfRemovedFaders(path.join(dataRoot, dir), live) : () => [];
    for (const fader of show.emptied) {
      const file = dir + "/faders/" + fader.id + ".json";
      const uses = users(fader.id);
      if (uses.length) throw new Error(say(`Le fader ${file} est utilisé par ${uses.join(", ")}.`, `Fader ${file} is still used by ${uses.join(", ")}.`));
      if (!input.allowLosses) throw new Error(say(
        `Le fader ${file} exige une suppression confirmée et un niveau stable.`, `Removing fader ${file} requires confirmation and a settled level.`));
      const before = readMigrationFile(dataRoot, file);
      if (stableStringify(ChannelFaderSchema.parse(JSON.parse(before.toString("utf8")))) !== stableStringify(fader) ||
          (live && stableStringify(live.faders.get(fader.id)) !== stableStringify(fader))) conflict(file);
      const mode = lstatSync(path.join(dataRoot, file)).mode & 0o777;
      const prior = input.restore?.get(file);
      if (prior?.exact) {
        if (prior.before !== null || !prior.after?.equals(before) || mode !== prior.mode) conflict(file);
        restored.add(file);
      }
      addFile({ file, before, after: null, mode, exact: true, bindings: bindings(file, faderImages.fixtures(fader), prior?.exact ? prior : undefined) });
      if (live) adopt.push(() => {
        live.faders.adoptRemoval(fader.id);
        live.glide.forget("fader:" + fader.id);
      });
    }
    for (const prior of byCollection.get(dir + "/faders") ?? []) {
      if (prior.after !== null) continue;
      const { file } = prior;
      if (readMigrationImage(dataRoot, file) !== null || !prior.before) conflict(file);
      const before = ChannelFaderSchema.parse(JSON.parse(prior.before.toString("utf8")));
      const pinned = bindings(file, faderImages.fixtures(before), prior);
      const back = planFixtureReferences(input.inverse, { faders: [before], looks: [], canvases: [] });
      if (file !== dir + "/faders/" + before.id + ".json" || live?.faders.get(before.id) || !back.emptied.length ||
          back.carried.some(row => row.fate !== "lost" || row.why !== "absent")) conflict(file);
      addFile({ file, before: null, after: prior.before, mode: prior.mode, exact: true, bindings: pinned });
      restored.add(file);
      if (live) adopt.push(() => {
        live.glide.forget("fader:" + before.id);
        live.faders.adoptPersisted(before);
      });
    }
  }
  const canvases = planFixtureReferences(remaps, { looks: [], faders: [], canvases: writes.canvases.map(item => item.before) });
  const lostHeads = canvases.carried.filter(row => row.fate === "lost");
  if (lostHeads.some(row => !input.allowLosses || !remaps.get(row.fixture)?.canDropHead?.(row.from)) || stableStringify(canvases.canvases) !== stableStringify(writes.canvases.map(row => row.after))) {
    throw new Error("Lossy canvas migration is unavailable");
  }
  accept(venueRoot + "/fixtures", writes.fixtures, PatchedFixtureSchema, venue.fixtures);
  for (const group of corrections) {
    // The open venue's records are live; another venue's are files only, and only for a shared definition.
    if (group.live ? !group.dir.startsWith(venueRoot + "/") : folder !== "shared" || group.dir.startsWith(venueRoot + "/")) throw new Error("Invalid correction migration: " + group.dir);
    if (group.kind === "models") accept(group.dir, group.changes, ModelOverridesSchema, group.live ? venue.models : undefined);
    else accept(group.dir, group.changes, PatchedFixtureSchema, group.live ? venue.fixtures : undefined);
  }
  for (const row of lostHeads) exactCanvases.add(row.id);
  accept(venueRoot + "/canvases", writes.canvases, CanvasSchema, venue.canvases, undefined, exactCanvases, canvasImages);
  acceptHistorical(venueRoot + "/canvases", canvasImages, venue.canvases);
  for (const member of historical) {
    const [scope, owner, collection, leaf] = member.file.split("/");
    if (scope === "shows" && owner === activeShow && collection === "looks") exactLooks.add(leaf!.slice(0, -5));
    if (scope === "venues" && collection === "canvases") exactCanvases.add(leaf!.slice(0, -5));
  }

  // The venue corrections a receipt carried that today's plan leaves alone come back as they were, when nobody
  // changed them since; a correction changed since keeps its current state.
  for (const prior of input.restore?.values() ?? []) {
    const { file } = prior;
    if (prior.exact || !correctionRecord(file) || files.some(member => member.file === file) || !prior.before || !prior.after) continue;
    const current = readMigrationImage(dataRoot, file);
    if (!current?.equals(prior.after)) {
      remapped.push(file);
      continue;
    }
    const [, owner, collection] = file.split("/");
    const schema = collection === "models" ? ModelOverridesSchema : PatchedFixtureSchema;
    const desired = schema.parse(JSON.parse(prior.before.toString("utf8")));
    // Only a record whose model or fixture still reads the restored file, in its own venue, gets its old settings
    // back: a venue that took its own copy since keeps its current corrections.
    const reads = owner === venueId ? path.resolve(venue.definitionFileFor(desired.manufacturer, desired.model)?.path ?? "") === path.resolve(qxf.target)
      : resolvesInVenue(dataRoot, owner!, desired, qxf.target);
    if (!reads) {
      kept.push(file);
      continue;
    }
    if (owner === venueId) {
      const live = collection === "models" ? venue.models : venue.fixtures;
      const now = schema.parse(JSON.parse(current.toString("utf8")));
      if (live.hasPendingLive(now.id) || stableStringify(live.get(now.id)) !== stableStringify(now)) conflict(file);
      adopt.push(() => (live as Collection<typeof desired>).adoptPersisted(desired));
    } else if (folder !== "shared") conflict(file);
    addFile({ file, before: current, after: prior.before });
    restored.add(file);
  }
  for (const member of historical) if (!restored.has(member.file)) conflict(member.file);
  const adoptPlayback = runtime.prepareDefinitionPlayback(remaps, input.inverse, exactLooks, exactCanvases);
  const sourceRevision = (input.restore || files.some(member => member.exact)) ? createHash("sha256").update(JSON.stringify(files.map(file =>
    [file.file, file.before === null ? null : createHash("sha256").update(file.before).digest("hex"), file.mode, file.bindings]))).digest("hex") : undefined;
  return {
    receiptReview: input.restore && { members: input.restore.size, restored: [...restored], remapped, kept }, sourceRevision,
    publish(write = writeWhole) {
      runtime.assertExclusiveDefinitionPublication?.();
      input.assertSource();
      let adoptDefinitions: (() => void) | undefined;
      const stamp = publishMigrationFiles(dataRoot, files, "definition", {
        at: input.at, write, checkPublished: () => { adoptDefinitions = venue.prepareDefinitionRefresh(true, qxf.target); },
        requireRecovery: () => runtime.requireDefinitionRecovery(), ...(folder === "shared" && { sharedVenue: venueId }),
      });
      // No I/O or callbacks between the disk commit and these in-memory assignments.
      adoptDefinitions?.();
      for (const apply of adopt) apply();
      adoptPlayback();
      venue.store.notifyCommittedBatch();
      if (changedShow && files.some(member => member.file.startsWith("shows/" + activeShow + "/"))) runtime.store.notifyCommittedBatch();
      return stamp;
    },
  };
}
