/** An exact reference image is only reversible on the patch and effective channel/head layout that produced it. */
import { createHash } from "node:crypto";
import path from "node:path";
import { say } from "../../../core/lang.js";
import type { MigrationBinding, MigrationFile } from "../data/definition-migration-journal.js";
import { stableStringify } from "../data/store.js";
import { readDefinitionText } from "../venue/definition-files.js";
import { headsOf } from "../venue/heads.js";
import { findMode, GENERIC_DIMMER, type FixtureDefinition } from "../venue/qxf-import.js";
import type { PatchedFixture, Venue } from "../venue/venue.js";
import { engineValues } from "./library-edit-impact.js";
import type { Replacement } from "./library-edit-migration.js";

const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

export function referenceBindings(venue: Venue, changes: readonly Replacement<PatchedFixture>[],
  qxf: { target: string; before: Buffer | null; after: Buffer; replaces?: string }, replacement: FixtureDefinition) {
  const projected = new Map(changes.map(change => [change.before.id, change.after]));
  const cached = new Map<string, MigrationBinding>();
  const sources = new Map<string, { before: string; after: string }>();
  const fileIdentity = (file: string, after: boolean): [number, string, string] => {
    let hashes = sources.get(file);
    if (!hashes) {
      const target = file === qxf.target;
      // A definition the edit creates had no bytes before it.
      const before = target ? (qxf.before ? digest(qxf.before) : "absent") : digest(readDefinitionText(file).bytes);
      hashes = { before, after: target ? digest(qxf.after) : before };
      sources.set(file, hashes);
    }
    return [venue.libraryDirs.indexOf(path.dirname(file)), path.basename(file), after ? hashes.after : hashes.before];
  };
  const fingerprint = (patch: PatchedFixture, after: boolean): string | undefined => {
    const source = venue.definitionFileFor(patch.manufacturer, patch.model);
    const { to, def, mode: currentMode } = venue.definitionModeFor(patch);
    if (!def || (!source && def !== GENERIC_DIMMER)) return undefined;
    // The copy for this venue takes over from the shared file its fixtures read: pin the copy, as a later read will.
    const replacing = after && (source?.path === qxf.target || (qxf.replaces !== undefined && source?.path === qxf.replaces));
    const effective = replacing ? replacement : def;
    const mode = replacing ? findMode(effective, to.mode ?? patch.mode) : currentMode;
    if (!mode) return undefined;
    // A QXF can shadow the built-in under identical names and channel semantics.
    const identity = replacing ? fileIdentity(qxf.target, true) : source ? fileIdentity(source.path, after) : ["builtin:qlc-generic-dimmer"];
    const overrides = venue.overridesOf(patch);
    const heads = headsOf(effective, mode, overrides.heads);
    // Pin both the library file and the interpretation of its effective mode. Head corrections
    // and derived heads may change what a saved index controls without any change to that QXF.
    return digest(stableStringify([path.basename(venue.store.root), patch.id, patch.universe, patch.address,
      patch.manufacturer, patch.model, patch.mode, engineValues(effective, mode), [...heads.heads],
      ...identity, overrides]));
  };
  return (file: string, fixtures: string[], prior?: MigrationFile): MigrationBinding[] => {
    const ids = [...new Set(fixtures)].sort();
    const previous = new Map(prior?.bindings?.map(binding => [binding.fixture, binding]));
    const conflict = (id: string): never => {
      const fixture = venue.fixtures.get(id);
      const name = fixture ? fixture.name + " (" + id + ")" : id;
      throw new Error(say(`Conflit de migration : vérifiez le patch et le mode du projecteur ${name} pour ${file}.`,
        `Migration conflict: review the patch and mode of fixture ${name} for ${file}.`));
    };
    if (!ids.length || (prior && previous.size !== ids.length)) conflict(ids.join(", "));
    return ids.map(id => {
      let pair = cached.get(id);
      if (!pair) {
        const patch = venue.fixtures.get(id);
        const before = patch && fingerprint(patch, false);
        const after = patch && fingerprint(projected.get(id) ?? patch, true);
        if (!before || !after) return conflict(id);
        pair = { fixture: id, before, after };
        cached.set(id, pair);
      }
      const old = previous.get(id);
      if (prior && (old?.after !== pair.before || old.before !== pair.after)) return conflict(id);
      return pair;
    });
  };
}
