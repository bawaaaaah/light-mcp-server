/** Venue corrections tied to a definition's content (decision of 2026-12-01): carried over when it is mechanical,
 * otherwise named. Mode dependencies and fade ranges are signed on their mode; wheel slots are keyed by the first
 * DMX value of their range. Pure: the caller reads and writes the records. */
import { say } from "../../../core/lang.js";
import { modeSignature } from "../venue/mode-dependencies.js";
import type { FixtureOverrides, WheelOverrides } from "../venue/overrides.js";
import type { FixtureCapability, FixtureDefinition, FixtureMode } from "../venue/qxf-import.js";
import { labelsOnly } from "./library-edit-impact.js";

export interface CarriedCorrections {
  overrides: FixtureOverrides;
  /** What was carried over, said for the preview. */
  carried: string[];
  /** What no longer applies after the edit and cannot be carried over. */
  lost: string[];
}

const exactMode = (def: FixtureDefinition, name: string): FixtureMode | undefined => {
  const modes = def.modes.filter((mode) => mode.name === name);
  return modes.length === 1 ? modes[0] : undefined;
};

/** The capability of the edited channel standing for an old one: same position in an unchanged count, else
 * the only one of the same, unique, name. */
function counterpart(before: readonly FixtureCapability[], after: readonly FixtureCapability[], index: number): FixtureCapability | undefined {
  if (before.length === after.length) return after[index];
  const name = before[index]?.name;
  const same = (caps: readonly FixtureCapability[]) => caps.filter((cap) => cap.name === name);
  return name !== undefined && same(before).length === 1 && same(after).length === 1 ? same(after)[0] : undefined;
}

function carryWheel(old: FixtureDefinition, definition: FixtureDefinition, wheel: WheelOverrides, carried: string[], lost: string[]): WheelOverrides {
  const slots = wheel.slots;
  if (!slots) return wheel;
  const wheels = [...old.channels.values()].filter((channel) => channel.attribute === "colorWheel");
  const next: NonNullable<WheelOverrides["slots"]> = {};
  const moves = new Map<string, string>();
  for (const key of Object.keys(slots)) {
    const targets = new Set<string>();
    let found = false;
    let unknown = false;
    for (const channel of wheels) {
      const index = channel.capabilities.findIndex((cap) => cap.min === Number(key));
      if (index < 0) continue;
      found = true;
      const now = definition.channels.get(channel.name);
      const match = now?.attribute === "colorWheel" ? counterpart(channel.capabilities, now.capabilities, index) : undefined;
      if (match) targets.add(String(match.min));
      else unknown = true;
    }
    // A key no range of the old wheel starts at was already without effect: left as it is.
    if (!found || (!unknown && targets.size === 1 && targets.has(key))) continue;
    if (unknown || targets.size !== 1) lost.push(say(`case de roue ${key}`, `wheel slot ${key}`));
    else moves.set(key, [...targets][0]!);
  }
  const taken = new Set(Object.keys(slots).filter((key) => !moves.has(key)));
  for (const [key, value] of Object.entries(slots)) {
    const to = moves.get(key);
    if (to === undefined) next[key] = value;
    else if (taken.has(to) || Object.hasOwn(next, to)) {
      lost.push(say(`case de roue ${key}`, `wheel slot ${key}`));
      next[key] = value;
    } else {
      next[to] = value;
      carried.push(say(`case de roue ${key} → ${to}`, `wheel slot ${key} → ${to}`));
    }
  }
  return { ...wheel, slots: next };
}

/** One record's corrections (a model's or a fixture's own) once `old` becomes `definition`. */
export function carryCorrections(old: FixtureDefinition, definition: FixtureDefinition, overrides: FixtureOverrides | undefined): CarriedCorrections {
  const carried: string[] = [];
  const lost: string[] = [];
  const next: FixtureOverrides = { ...overrides };
  const resign = <T extends { signature: string }>(entries: Record<string, T> | undefined, label: (mode: string) => string): Record<string, T> | undefined => {
    if (!entries) return undefined;
    const out = { ...entries };
    for (const [key, entry] of Object.entries(entries)) {
      if (!key.startsWith("mode:")) continue;
      const name = key.slice("mode:".length);
      const before = exactMode(old, name);
      // Only what applied before the edit is carried or named.
      if (!before || before.capabilityAliases || entry.signature !== modeSignature({ def: old, mode: before })) continue;
      const after = exactMode(definition, name);
      const signature = after && modeSignature({ def: definition, mode: after });
      if (signature === entry.signature) continue;
      if (after && signature && !after.capabilityAliases && labelsOnly(old, before, definition, after)) {
        out[key] = { ...entry, signature };
        carried.push(label(name));
      } else lost.push(label(name));
    }
    return out;
  };
  const dependencies = resign(overrides?.dependencies, (name) => say(`dépendances du mode « ${name} »`, `dependencies of mode “${name}”`));
  if (dependencies) next.dependencies = dependencies;
  const fadeRanges = resign(overrides?.fadeRanges, (name) => say(`plages sans fondu du mode « ${name} »`, `no-fade ranges of mode “${name}”`));
  if (fadeRanges) next.fadeRanges = fadeRanges;
  if (overrides?.wheel) next.wheel = carryWheel(old, definition, overrides.wheel, carried, lost);
  return { overrides: next, carried, lost };
}
