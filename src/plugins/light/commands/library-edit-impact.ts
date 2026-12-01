/** Preview a private QXF against the patch. A change requiring live remapping stays blocked until
 * the T6 transaction can include the definition file and every show sharing this venue. */
import { say } from "../../../core/lang.js";
import { stableStringify } from "../data/store.js";
import type { ShowRuntime } from "../show/runtime.js";
import { answersTo, legacyNamesOf, type DefinitionEncoding } from "../venue/definition-files.js";
import { headsOf } from "../venue/heads.js";
import { remapByName, type Remap, type ModeLayout, type ChannelFate } from "../venue/mode-change.js";
import { patchOverlaps, patchBeyondUniverse, overlapMessage, beyondMessage, type PatchOverlap, type PatchBeyond } from "../venue/patch-check.js";
import { findMode, type FixtureDefinition, type FixtureMode } from "../venue/qxf-import.js";
import type { PatchedFixture } from "../venue/venue.js";
import type { Replacement } from "./library-edit-migration.js";
import type { HeadOverrides } from "../venue/overrides.js";

function layout(def: FixtureDefinition | undefined, mode: FixtureMode | undefined, overrides?: HeadOverrides): ModeLayout {
  if (!def || !mode) return { channels: [], heads: new Map() };
  const heads = new Map<number, number[]>();
  for (const [head, colors] of headsOf(def, mode, overrides).heads) heads.set(head, Object.values(colors));
  return { channels: mode.channels, heads };
}

/** An explicit patch mode migration requires a new observation on the physical fixture. */
export function migratedPatch(fixture: PatchedFixture, definition: FixtureDefinition, mode: string): PatchedFixture {
  const { physicalModeSignature: _previousObservation, ...patch } = fixture;
  return { ...patch, manufacturer: definition.manufacturer, model: definition.model, mode };
}

/** Every offset keeps its channel name and every head its offsets: stored references stay valid. */
function sameReferences(before: ModeLayout, after: ModeLayout): boolean {
  return stableStringify(before.channels) === stableStringify(after.channels) && stableStringify([...before.heads]) === stableStringify([...after.heads]);
}

/** The used modes (by resolved name) that an edit removes or whose channels or heads move: the references
 * another venue keeps would no longer hold. Head corrections of that venue are not read. */
export function movedModes(old: FixtureDefinition | undefined, definition: FixtureDefinition, modes: readonly string[]): string[] {
  return [...new Set(modes.filter((name) => {
    const before = old && findMode(old, name);
    if (!before) return false;
    const after = findMode(definition, name);
    return !after || !sameReferences(layout(old, before), layout(definition, after));
  }))].sort();
}

export function engineValues(def: FixtureDefinition | undefined, mode: FixtureMode | undefined): string {
  if (!def || !mode) return "";
  return stableStringify({
    manufacturer: def.manufacturer, model: def.model, type: def.type,
    panMax: def.panMax, tiltMax: def.tiltMax, beamAngle: def.beamAngle, beamAngleMin: def.beamAngleMin,
    mode, channels: mode.channels.map((name) => def.channels.get(name)),
  });
}

interface ModeImpact {
  id: string;
  name: string;
  from: string;
  to?: string;
  channels: { before: number; after?: number };
  address: { universe: number; from: number; lastBefore: number; lastAfter?: number };
  offsets: ChannelFate[];
}

export interface FixtureEditImpact {
  usedBy: { id: string; name: string }[];
  /** Patched fixtures whose engine values change with every offset and head in place (a renamed
   * capability, for instance). Their stored references stay valid, so no report runs. */
  relabelled: string[];
  fixtures: ModeImpact[];
  writes: Replacement<PatchedFixture>[];
  remaps: Map<string, Remap>;
  inverse: Map<string, Remap>;
  blockers: string[];
  irreversiblePatches: { fixture: string; from: string; to: string; reason: "retained" | "spelling" | "convergence" }[];
  aliasModes: { id: string; manufacturer: string; model: string; mode: string; target: string }[];
  mappingRequired: string[];
  modes: string[];
  overlaps: (PatchOverlap & { message: string })[];
  beyond: (PatchBeyond & { message: string })[];
}

export function fixtureEditImpact(
  show: ShowRuntime, target: string, old: FixtureDefinition | undefined, definition: FixtureDefinition, encoding: DefinitionEncoding,
  modeMap: Readonly<Record<string, string>>,
): FixtureEditImpact {
  const venue = show.venue;
  const usedBy: { id: string; name: string }[] = [];
  const relabelled: string[] = [];
  const fixtures: ModeImpact[] = [];
  const blockers: string[] = [];
  const writes: Replacement<PatchedFixture>[] = [];
  const remaps = new Map<string, Remap>();
  const inverse = new Map<string, Remap>();
  const counts = new Map<string, { channels: number; kind: string }>();
  const mappingRequired = new Set<string>();
  const legacy = legacyNamesOf(definition, encoding);
  const mappings = new Map(Object.entries(modeMap));
  const exact = (def: FixtureDefinition | undefined, name: string) => def?.modes.filter((m) => m.name === name) ?? [];
  for (const [from, to] of mappings) {
    if (exact(old, from).length !== 1 || exact(definition, to).length !== 1) blockers.push(say(
      `Correspondance de modes inconnue ou ambiguë « ${from} » → « ${to} ».`,
      `Unknown or ambiguous mode mapping “${from}” → “${to}”.`,
    ));
    else if (from !== to && exact(definition, from).length) blockers.push(say(
      `Le mode « ${from} » est conservé. Une correspondance est réservée aux modes renommés ou supprimés.`,
      `Mode “${from}” is retained. Mappings are reserved for renamed or deleted modes.`,
    ));
  }
  const aliasModes: FixtureEditImpact["aliasModes"] = [];
  for (const alias of venue.aliases.list().sort((a, b) => a.id.localeCompare(b.id))) {
    if (!old || venue.definitionFileFor(alias.from.manufacturer, alias.from.model)?.path !== target) continue;
    for (const [mode, destination] of Object.entries(alias.modes).sort(([a], [b]) => a.localeCompare(b))) {
      const original = findMode(old, destination);
      if (!original || findMode(definition, destination)?.name === original.name) continue;
      aliasModes.push({ id: alias.id, ...alias.from, mode, target: original.name });
      blockers.push(say(
        `L’alias ${alias.from.manufacturer} ${alias.from.model}, mode « ${mode} », utilise encore le mode « ${original.name} ».`,
        `Alias ${alias.from.manufacturer} ${alias.from.model}, mode “${mode}”, still uses mode “${original.name}”.`,
      ));
    }
  }
  const irreversiblePatches: FixtureEditImpact["irreversiblePatches"] = [];
  const sourcesByDestination = new Map<string, Set<string>>();
  for (const fixture of venue.fixtures.list().sort((a, b) => a.id.localeCompare(b.id))) {
    const { to, mode: before, def } = venue.definitionModeFor(fixture);
    const usesFile = venue.definitionFileFor(fixture.manufacturer, fixture.model)?.path === target;
    const matches = answersTo(definition, to, legacy);
    if (!usesFile && (!matches || (def && answersTo(def, to) === "direct"))) continue;
    usedBy.push({ id: fixture.id, name: fixture.name });
    if (!usesFile || !old || old.manufacturer !== definition.manufacturer || old.model !== definition.model || !matches) {
      blockers.push(say(`${fixture.name} — le patch utilise l’identité de ce modèle. Conservez son fabricant et son modèle.`,
        `${fixture.name} — the patch uses this model identity. Keep its manufacturer and model.`));
      continue;
    }
    const naturallyResolved = findMode(definition, to.mode ?? fixture.mode);
    if (!before) {
      if (naturallyResolved) blockers.push(say(`${fixture.name} — le mode initial « ${fixture.mode} » est inconnu.`, `${fixture.name} — original mode “${fixture.mode}” is unknown.`));
      continue;
    }
    const destination = exact(definition, before.name).length ? before.name : mappings.get(before.name) ?? before.name;
    const candidates = exact(definition, destination);
    const after = candidates.length === 1 ? candidates[0] : undefined;
    if (!mappings.has(before.name) && naturallyResolved?.name === before.name &&
        engineValues(def, before) === engineValues(definition, naturallyResolved)) continue;
    const updated = after && (before.name !== after.name || naturallyResolved?.name !== after.name)
      ? migratedPatch(fixture, definition, after.name) : fixture;
    if (after && updated === fixture && engineValues(def, before) === engineValues(definition, after)) continue;
    const overrides = venue.overridesOf(fixture).heads;
    const oldLayout = layout(def, before, overrides);
    const newLayout = layout(definition, after, overrides);
    if (after && updated === fixture && sameReferences(oldLayout, newLayout)) {
      relabelled.push(fixture.id);
      continue;
    }
    const remap = remapByName(oldLayout, newLayout);
    const offsets = after ? before.channels.map((_, i) => remap.channel(i)).filter((c) => c.kind !== "same") : [];
    fixtures.push({ id: fixture.id, name: fixture.name, from: before.name, to: after?.name,
      channels: { before: before.channels.length, after: after?.channels.length }, offsets,
      address: { universe: fixture.universe, from: fixture.address, lastBefore: fixture.address + before.channels.length - 1, lastAfter: after && fixture.address + after.channels.length - 1 } });
    if (!after) {
      mappingRequired.add(before.name);
      blockers.push(say(`${fixture.name} — choisissez le mode qui remplace « ${before.name} ».`, `${fixture.name} — choose a replacement for mode “${before.name}”.`));
      continue;
    }
    if (updated !== fixture) {
      writes.push({ before: fixture, after: updated });
      const sources = sourcesByDestination.get(after.name) ?? new Set<string>();
      sources.add(before.name);
      sourcesByDestination.set(after.name, sources);
      // A QXF restore retains modes present in both files, and a mode change writes canonical patch names.
      const reason = exact(old, after.name).length && after.name !== before.name ? "retained"
        : fixture.manufacturer !== definition.manufacturer || fixture.model !== definition.model || fixture.mode !== before.name ? "spelling" : undefined;
      if (reason) irreversiblePatches.push({ fixture: fixture.id, from: before.name, to: after.name, reason });
    }
    remaps.set(fixture.id, remap);
    inverse.set(fixture.id, remapByName(newLayout, oldLayout));
    counts.set(fixture.id, { channels: after.channels.length, kind: `${updated.manufacturer}|${updated.model}|${updated.mode}` });
  }
  for (const fixture of fixtures) {
    if (fixture.to && (sourcesByDestination.get(fixture.to)?.size ?? 0) > 1) {
      irreversiblePatches.push({ fixture: fixture.id, from: fixture.from, to: fixture.to, reason: "convergence" });
    }
  }
  const current = counts.size ? venue.patchRanges(true).sort((a, b) => a.id.localeCompare(b.id)) : [];
  const ranges = current.map((r) => ({ ...r, ...counts.get(r.id) }));
  const pair = (o: { a: string; b: string }) => JSON.stringify([o.a, o.b]);
  const existingOverlaps = new Map(patchOverlaps(current).map((o) => [pair(o), o]));
  const existingBeyond = new Map(patchBeyondUniverse(current).map((b) => [b.id, b.last]));
  const fixtureName = (id: string) => venue.fixtures.get(id)?.name ?? id;
  const overlaps = patchOverlaps(ranges).filter((o) => (counts.has(o.a) || counts.has(o.b)) && (existingOverlaps.get(pair(o))?.to ?? 0) < o.to)
    .map((o) => ({ ...o, message: overlapMessage(o, fixtureName) }));
  const beyond = patchBeyondUniverse(ranges).filter((b) => counts.has(b.id) && (existingBeyond.get(b.id) ?? 0) < b.last)
    .map((b) => ({ ...b, message: beyondMessage(b, fixtureName) }));
  return { usedBy, relabelled, fixtures, writes, remaps, inverse, blockers, irreversiblePatches, aliasModes, mappingRequired: [...mappingRequired], modes: definition.modes.map((m) => m.name), overlaps, beyond };
}
