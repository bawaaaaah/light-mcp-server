/** Preview a private QXF against the patch. A change requiring live remapping stays blocked until
 * the T6 transaction can include the definition file and every show sharing this venue. */
import { say } from "../../../core/lang.js";
import { stableStringify } from "../data/store.js";
import type { ShowRuntime } from "../show/runtime.js";
import { answersTo, legacyNamesOf, type DefinitionEncoding } from "../venue/definition-files.js";
import { headsOf } from "../venue/heads.js";
import { remapByName, planReferences, type Carried, type ModeLayout } from "../venue/mode-change.js";
import { patchOverlaps, patchBeyondUniverse, overlapMessage, beyondMessage } from "../venue/patch-check.js";
import { findMode, type FixtureDefinition, type FixtureMode } from "../venue/qxf-import.js";
import type { HeadOverrides } from "../venue/overrides.js";

function layout(def: FixtureDefinition | undefined, mode: FixtureMode | undefined, overrides?: HeadOverrides): ModeLayout {
  if (!def || !mode) return { channels: [], heads: new Map() };
  const heads = new Map<number, number[]>();
  for (const [head, colors] of headsOf(def, mode, overrides).heads) heads.set(head, Object.values(colors));
  return { channels: mode.channels, heads };
}

function engineValues(def: FixtureDefinition | undefined, mode: FixtureMode | undefined): string {
  if (!def || !mode) return "";
  return stableStringify({
    manufacturer: def.manufacturer, model: def.model, type: def.type,
    panMax: def.panMax, tiltMax: def.tiltMax, beamAngle: def.beamAngle, beamAngleMin: def.beamAngleMin,
    mode, channels: mode.channels.map((name) => def.channels.get(name)),
  });
}

interface EditImpact {
  usedBy: { id: string; name: string }[];
  references: { fixture: string; carried: Carried[] }[];
  blockers: string[];
}

export function fixtureEditImpact(show: ShowRuntime, target: string, definition: FixtureDefinition, encoding: DefinitionEncoding): EditImpact {
  const venue = show.venue;
  const usedBy: EditImpact["usedBy"] = [];
  const references: EditImpact["references"] = [];
  const blockers: string[] = [];
  const counts = new Map<string, number>();
  const legacy = legacyNamesOf(definition, encoding);
  for (const fixture of venue.fixtures.list()) {
    const { to, mode: before, def } = venue.definitionModeFor(fixture);
    const usesFile = venue.definitionFileFor(fixture.manufacturer, fixture.model)?.path === target;
    const matches = answersTo(definition, to, legacy);
    // A newly written definition can activate a previously unresolved fixture, or supersede a legacy match.
    if (!usesFile && (!matches || (def && answersTo(def, to) === "direct"))) continue;
    usedBy.push({ id: fixture.id, name: fixture.name });
    const after = matches ? findMode(definition, to.mode ?? fixture.mode) : undefined;
    if (usesFile && matches && engineValues(def, before) === engineValues(definition, after)) continue;
    const mode = before?.name ?? fixture.mode;
    blockers.push(say(
      `${fixture.name} — le mode « ${mode} » doit passer par le changement de mode DMX. Enregistrez sous un nouveau modèle pour garder le patch actuel.`,
      `${fixture.name} — mode “${mode}” requires a DMX mode change. Save as a new model to keep the current patch.`,
    ));
    counts.set(fixture.id, after?.channels.length ?? 1);
    const overrides = venue.overridesOf(fixture).heads;
    const remap = remapByName(layout(def, before, overrides), layout(definition, after, overrides));
    const { carried } = planReferences(fixture.id, remap, { looks: show.looks.list(), faders: show.faders.list(), canvases: venue.canvases.list() });
    references.push({ fixture: fixture.id, carried: carried.filter((item) => item.fate !== "same") });
  }
  if (counts.size) {
    const ranges = venue.patchRanges(true).map((r) => ({ ...r, channels: counts.get(r.id) ?? r.channels }));
    const name = (id: string) => venue.fixtures.get(id)?.name ?? id;
    for (const overlap of patchOverlaps(ranges)) {
      if (counts.has(overlap.a) || counts.has(overlap.b)) blockers.push(overlapMessage(overlap, name));
    }
    for (const beyond of patchBeyondUniverse(ranges)) {
      if (counts.has(beyond.id)) blockers.push(beyondMessage(beyond, name));
    }
  }
  return { usedBy, references, blockers };
}
