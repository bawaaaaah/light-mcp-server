import { say } from "../../../core/lang.js";
import { normaliseModeName } from "./qxf-import.js";
import { modeSignature } from "./mode-dependencies.js";
import type { FadeRangeRule, FixtureOverrides } from "./overrides.js";
import { trackChannels } from "./tracks.js";
import type { ResolvedFixture, Venue } from "./venue.js";

type Stored = FixtureOverrides["fadeRanges"];

function exactMode(f: ResolvedFixture, requested: string): boolean {
  if (f.mode.capabilityAliases) return false;
  const matches = requested === f.mode.name
    ? f.def.modes.filter(mode => mode.name === requested)
    : f.def.modes.filter(mode => normaliseModeName(mode.name) === normaliseModeName(requested));
  return matches.length === 1;
}

function eligibleOffsets(f: ResolvedFixture): number[] {
  return trackChannels(f).filter(channel => channel.kind !== "position" && channel.kind !== "wheel"
    && f.def.channels.has(channel.name)).map(channel => channel.offset);
}

function current(f: ResolvedFixture, stored: Stored, requested: string) {
  const entry = stored?.["mode:" + f.mode.name];
  const stale = Boolean(entry && (!exactMode(f, requested) || entry.signature !== modeSignature(f)));
  return { rules: stale ? [] : entry?.rules ?? [], stale };
}

export function activeFadeRanges(f: ResolvedFixture, stored: Stored, requested: string): ReadonlyMap<number, FadeRangeRule[]> {
  const result = new Map<number, FadeRangeRule[]>();
  for (const rule of current(f, stored, requested).rules) {
    const ranges = result.get(rule.offset) ?? [];
    ranges.push(rule);
    result.set(rule.offset, ranges);
  }
  return result;
}

export interface FadeRangesView {
  mode: string;
  channels: string[];
  eligible: number[];
  rules: FadeRangeRule[];
  stale: boolean;
}

export function fixtureFadeRanges(venue: Venue, id: string, replace?: FadeRangeRule[]): FadeRangesView {
  const f = venue.resolve(id);
  if ("error" in f) throw new Error(f.error);
  const requested = venue.definitionModeFor(f.patch).to.mode ?? f.patch.mode;
  if (!exactMode(f, requested)) throw new Error(say("Mode ambigu ou avec alias de capacité.", "Ambiguous mode or capability alias."));
  const eligible = eligibleOffsets(f);
  const stored = venue.modelRecord(f.patch)?.overrides.fadeRanges;
  if (replace !== undefined) {
    if (replace.some(rule => !eligible.includes(rule.offset))) throw new Error(say("Canal indisponible pour ces plages.", "Channel unavailable for these ranges."));
    const next = { ...stored };
    const key = "mode:" + f.mode.name;
    if (replace.length) next[key] = { signature: modeSignature(f), rules: replace };
    else delete next[key];
    venue.putOverridePart(id, "model", "fadeRanges", Object.keys(next).length ? next : undefined, true);
  }
  return { mode: f.mode.name, channels: f.mode.channels, eligible, ...(replace === undefined ? current(f, stored, requested) : { rules: replace, stale: false }) };
}
