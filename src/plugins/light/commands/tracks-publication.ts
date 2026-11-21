/** Publish a model’s individual fixture enable switches together under the definition writer lock. */
import path from "node:path";
import { MAX_MIGRATION_BYTES, MAX_MIGRATION_MEMBERS, publishMigrationFiles, readMigrationFile, type MigrationFile } from "../data/definition-migration-journal.js";
import { isRawJson, readExactJson } from "../data/exact-json.js";
import { stableStringify } from "../data/store.js";
import type { ShowRuntime } from "../show/runtime.js";
import { writeWhole } from "../venue/library.js";
import type { PatchedFixture } from "../venue/venue.js";

function jsonObject(value: unknown): Record<string, unknown> {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value) || isRawJson(value)) throw new Error("Invalid fixture tracks object");
  return Object.fromEntries(Object.entries(value));
}

/** Keep unknown fields and exact numeric tokens even inside the object whose switch is removed. */
function updateSwitch(text: string, enabled: boolean): Buffer {
  const raw = jsonObject(readExactJson(text));
  const overrides = jsonObject(raw.overrides);
  const tracks = jsonObject(overrides.tracks);
  if (enabled) tracks.enabled = true;
  else delete tracks.enabled;
  if (Object.keys(tracks).length) overrides.tracks = tracks;
  else delete overrides.tracks;
  if (Object.keys(overrides).length) raw.overrides = overrides;
  else delete raw.overrides;
  return Buffer.from(JSON.stringify(raw, null, 2) + "\n");
}

export function publishTrackSwitches(dataRoot: string, runtime: ShowRuntime, fixtures: readonly PatchedFixture[], enabled: boolean, write = writeWhole): void {
  runtime.store.assertAvailable();
  runtime.assertExclusiveDefinitionPublication?.();
  const { venue } = runtime;
  const venueId = path.basename(venue.store.root);
  if (path.resolve(dataRoot, "venues", venueId) !== path.resolve(venue.store.root)) throw new Error("Track correction outside the active venue");
  const changes = fixtures.filter(f => (f.overrides?.tracks?.enabled === true) !== enabled);
  if (!changes.length) return;
  if (changes.length > MAX_MIGRATION_MEMBERS) throw new Error("Track correction exceeds recovery limit");
  const files: MigrationFile<Buffer>[] = [];
  const adopt: PatchedFixture[] = [];
  let total = 0;
  for (const fixture of changes) {
    const file = "venues/" + venueId + "/fixtures/" + fixture.id + ".json";
    const bytes = readMigrationFile(dataRoot, file);
    const text = bytes.toString("utf8");
    const disk = venue.fixtures.validate(JSON.parse(text));
    if (stableStringify(disk) !== stableStringify(fixture) || stableStringify(venue.fixtures.get(fixture.id)) !== stableStringify(fixture)) {
      throw new Error("Track correction fixture changed: " + fixture.id);
    }
    const after = updateSwitch(text, enabled);
    total += bytes.length + after.length;
    if (total > MAX_MIGRATION_BYTES) throw new Error("Track correction exceeds recovery limit");
    adopt.push(venue.fixtures.validate(JSON.parse(after.toString("utf8"))));
    files.push({ file, before: bytes, after });
  }
  const backups: { stamp: string; relative: string }[] = [];
  try {
    for (const member of files) {
      const relative = path.posix.relative("venues/" + venueId, member.file);
      const stamp = venue.store.backup(relative, path.join(dataRoot, member.file), undefined, member.before);
      if (stamp) backups.push({ stamp, relative });
    }
    publishMigrationFiles(dataRoot, files, "fixture-tracks", { write, requireRecovery: () => runtime.requireDefinitionRecovery() });
  } catch (error) {
    if (!venue.store.quarantined) for (const { stamp, relative } of backups) venue.store.discardBackup(stamp, relative);
    throw error;
  }
  for (const next of adopt) venue.fixtures.adoptPersisted(next);
  venue.store.notifyCommittedBatch();
}
