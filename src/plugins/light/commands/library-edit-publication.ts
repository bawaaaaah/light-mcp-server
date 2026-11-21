/** Publish one already-confirmed, lossless definition remap under the library's writer lock. */
import { lstatSync } from "node:fs";
import path from "node:path";
import type { ZodType } from "zod";
import { MAX_MIGRATION_BYTES, MAX_MIGRATION_MEMBERS, prepareMigrationJournal, readMigrationFile, recoverDefinitionMigration, type MigrationFile } from "../data/definition-migration-journal.js";
import { ID_RE, stableStringify, type Collection } from "../data/store.js";
import { ChannelFaderSchema, LookSchema } from "../show/model.js";
import type { ShowRuntime } from "../show/runtime.js";
import { decodeDefinition } from "../venue/definition-files.js";
import { writeWhole } from "../venue/library.js";
import { parseQxf } from "../venue/qxf-import.js";
import { planFixtureReferences, type Remap } from "../venue/mode-change.js";
import { CanvasSchema, PatchedFixtureSchema } from "../venue/venue.js";
import type { DefinitionMigrationWrites, Replacement } from "./library-edit-migration.js";

interface Publication {
  dataRoot: string;
  runtime: ShowRuntime;
  writes: DefinitionMigrationWrites;
  remaps: ReadonlyMap<string, Remap>;
  inverse: ReadonlyMap<string, Remap>;
  qxf: { target: string; before: Buffer; after: Buffer };
  assertSource(): void;
}

// Node 22 exposes primitive source text to JSON.parse and can serialize a validated raw token.
// The project's ES2023 TypeScript library predates these methods.
const nativeJson = JSON as JSON & { rawJSON(source: string): object; isRawJSON(value: unknown): boolean };

function readExactJson(text: string): unknown {
  return JSON.parse(text, (_key: string, value: unknown, context?: { source?: string }) => {
    if (typeof value !== "number") return value;
    if (context?.source === undefined) throw new Error("Cannot preserve JSON number precision with this runtime");
    return context.source === JSON.stringify(value) ? value : nativeJson.rawJSON(context.source);
  });
}

/** Change only the known fields that moved. Schema defaults and unrecognised legacy metadata
 * stay as written, including fields of individual targets. Lossless remaps keep array order. */
function patchPersisted(raw: unknown, before: unknown, after: unknown): unknown {
  if (stableStringify(before) === stableStringify(after)) return raw;
  if (raw === undefined) return after;
  if (Array.isArray(before)) {
    if (!Array.isArray(after) || !Array.isArray(raw) || raw.length !== before.length || after.length !== before.length) {
      throw new Error("Cannot preserve legacy data across an array shape change");
    }
    return raw.map((entry, i) => patchPersisted(entry, before[i], after[i]));
  }
  if (before !== null && typeof before === "object") {
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || !after || typeof after !== "object" || Array.isArray(after)) {
      throw new Error("Cannot preserve legacy data across an object shape change");
    }
    const fields = new Map(Object.entries(raw));
    const old = new Map(Object.entries(before));
    for (const [key, next] of Object.entries(after)) {
      if (stableStringify(old.get(key)) !== stableStringify(next)) fields.set(key, patchPersisted(fields.get(key), old.get(key), next));
    }
    return Object.fromEntries(fields);
  }
  if (raw !== null && typeof raw === "object" && !nativeJson.isRawJSON(raw)) throw new Error("Cannot replace a legacy structure");
  return after;
}

export function publishDefinitionMigration(input: Publication, write = writeWhole): void {
  const { dataRoot, runtime, writes, remaps, qxf } = input;
  const { venue } = runtime;
  runtime.store.assertAvailable();
  runtime.assertExclusiveDefinitionPublication?.();
  const activeShow = path.basename(runtime.store.root);
  const venueRoot = path.posix.join("venues", path.basename(venue.store.root));
  if (path.resolve(dataRoot, venueRoot) !== path.resolve(venue.store.root) ||
      path.resolve(dataRoot, "shows", activeShow) !== path.resolve(runtime.store.root) ||
      path.dirname(path.resolve(qxf.target)) !== path.resolve(venue.store.root, "fixture-definitions")) {
    throw new Error("Definition migration outside the active venue or show");
  }
  const definition = parseQxf(decodeDefinition(qxf.after).text);
  for (const { before, after } of writes.fixtures) {
    const changed = { ...before, manufacturer: definition.manufacturer, model: definition.model, mode: after.mode };
    if (stableStringify(changed) !== stableStringify(after) || definition.modes.filter(mode => mode.name === after.mode).length !== 1) {
      throw new Error("Invalid fixture mode migration: " + before.id);
    }
  }
  const count = 1 + writes.fixtures.length + writes.canvases.length + writes.shows.reduce((n, show) => n + show.looks.length + show.faders.length, 0);
  if (count > MAX_MIGRATION_MEMBERS) throw new Error("Definition migration exceeds recovery limit");
  let size = qxf.before.length + qxf.after.length;
  const files: MigrationFile[] = [{ file: venueRoot + "/fixture-definitions/" + path.basename(qxf.target), before: qxf.before, after: qxf.after }];
  const adopt: (() => void)[] = [];
  const changedShow = writes.shows.find(show => show.id === activeShow);
  const accept = <T extends { id: string }>(dir: string, changes: readonly Replacement<T>[], schema: ZodType<T>, live?: Collection<T>,
    persisted?: (disk: T, current: T) => T) => {
    for (const change of changes) {
      const before = schema.parse(change.before);
      const after = schema.parse(change.after);
      if (!ID_RE.test(before.id) || after.id !== before.id) throw new Error("Invalid definition migration entity id");
      const file = dir + "/" + before.id + ".json";
      const bytes = readMigrationFile(dataRoot, file);
      const text = bytes.toString("utf8");
      const disk = schema.parse(JSON.parse(text));
      const comparable = persisted && live?.hasPendingLive(before.id) ? persisted(disk, before) : disk;
      if (stableStringify(comparable) !== stableStringify(before) || (live && stableStringify(live.get(before.id)) !== stableStringify(before))) {
        throw new Error("Definition migration entity changed: " + file);
      }
      const patched = patchPersisted(readExactJson(text), disk, after);
      const encoded = JSON.stringify(patched, null, 2) + "\n";
      if (stableStringify(schema.parse(JSON.parse(encoded))) !== stableStringify(after)) throw new Error("Cannot safely migrate legacy entity: " + file);
      const next = Buffer.from(encoded);
      size += bytes.length + next.length;
      if (size > MAX_MIGRATION_BYTES) throw new Error("Definition migration exceeds recovery limit");
      files.push({ file, before: bytes, after: next });
      if (live) adopt.push(() => live.adoptPersisted(after));
    }
  };
  if (new Set(writes.shows.map(show => show.id)).size !== writes.shows.length) throw new Error("Duplicate definition migration show");
  for (const show of writes.shows) {
    if (!ID_RE.test(show.id) || show.emptied.length) throw new Error("Unsupported deleted or invalid migration member");
    const live = show === changedShow ? runtime : undefined;
    const dir = "shows/" + show.id;
    const planned = planFixtureReferences(remaps, {
      looks: show.looks.map(item => item.before), faders: show.faders.map(item => item.before), canvases: [],
    });
    if (planned.carried.some(row => row.fate === "lost")) throw new Error("Lossy definition migration is unavailable");
    if (stableStringify(planned.looks) !== stableStringify(show.looks.map(row => row.after)) ||
        stableStringify(planned.faders) !== stableStringify(show.faders.map(row => row.after))) throw new Error("Inconsistent show definition migration");
    accept(dir + "/looks", show.looks, LookSchema, live?.looks);
    accept(dir + "/faders", show.faders, ChannelFaderSchema, live?.faders, (disk, current) => ({ ...disk, level: current.level }));
  }
  const canvases = planFixtureReferences(remaps, { looks: [], faders: [], canvases: writes.canvases.map(item => item.before) });
  if (canvases.carried.some(row => row.fate === "lost") || stableStringify(canvases.canvases) !== stableStringify(writes.canvases.map(row => row.after))) {
    throw new Error("Lossy canvas migration is unavailable");
  }
  accept(venueRoot + "/fixtures", writes.fixtures, PatchedFixtureSchema, venue.fixtures);
  accept(venueRoot + "/canvases", writes.canvases, CanvasSchema, venue.canvases);

  const adoptPlayback = runtime.prepareDefinitionPlayback(remaps, input.inverse);
  input.assertSource();
  const commit = prepareMigrationJournal(dataRoot, files);
  let adoptDefinitions: (() => void) | undefined;
  try {
    for (const member of files) {
      const target = path.join(dataRoot, member.file);
      write(target, member.after, false, () => {
        if (!readMigrationFile(dataRoot, member.file).equals(member.before)) throw new Error("Definition migration member changed: " + member.file);
      }, lstatSync(target).mode & 0o777);
    }
    adoptDefinitions = venue.prepareDefinitionRefresh(true, qxf.target);
    for (const member of files) {
      if (!readMigrationFile(dataRoot, member.file).equals(member.after)) throw new Error("Definition migration publication changed: " + member.file);
    }
    commit();
  } catch (error) {
    try {
      recoverDefinitionMigration(dataRoot);
    } catch (recoveryError) {
      runtime.requireDefinitionRecovery();
      throw new AggregateError([error, recoveryError], "Definition migration needs recovery", { cause: recoveryError });
    }
    throw error;
  }
  // No I/O, commands, rule evaluation or user callbacks between the disk commit and these
  // in-memory assignments. A failed file operation never touches a live timer, player or hold.
  adoptDefinitions?.();
  for (const apply of adopt) apply();
  adoptPlayback();
  venue.store.notifyCommittedBatch();
  if (changedShow && (changedShow.looks.length || changedShow.faders.length)) runtime.store.notifyCommittedBatch();
}
