/** Capability classification shared by the QXF parser and the definition editor. */
export type CapabilityTag = "soundActive" | "autoProgram" | "builtinMacro" | "strobe" | "reset" | "uv" | "machine";

/** What a capability range does, for an allowlist rule (« fixed colours and dimmer only »). */
export const CAPABILITY_KINDS = ["colour", "intensity", "strobe", "gobo", "prism", "beam", "rotation", "speed", "effect", "maintenance"] as const;
export type CapabilityKind = (typeof CAPABILITY_KINDS)[number];

/**
 * A range's kind, from its QLC+ preset, then its name. « neutral » (no function, open, closed,
 * stop, off) is what a channel rests on: an allowlist never forbids it. Unknown ranges are « other »,
 * which an allowlist does not let through.
 */
export function capabilityKind(c: { name: string; preset?: string; color?: string; tags?: readonly CapabilityTag[] }): CapabilityKind | "neutral" | "other" {
  const p = c.preset ?? "";
  const n = c.name.trim();
  if (isNeutral(n, p)) return "neutral";
  if (/^Color/.test(p) || c.color) return "colour";
  if (/^Intensity/.test(p)) return "intensity";
  if (/Strobe|Pulse|Ramp/.test(p) || /strobe/i.test(n)) return "strobe";
  if (/^Gobo|^GenericPicture/.test(p) || /gobo/i.test(n)) return "gobo";
  if (/^Prism/.test(p) || /prism/i.test(n)) return "prism";
  if (/^Beam/.test(p) || /zoom|focus|iris|frost/i.test(n)) return "beam";
  if (/^Rotation/.test(p)) return "rotation";
  // a reset as tagged (its channel's name weighed in), else as its own name and preset say: never « No reset » nor « Tilt reset off »
  if (/^Lamp/.test(p) || (c.tags ? c.tags.includes("reset") : isResetCapability(n, p)) || /\blamps?\b/i.test(n)) return "maintenance";
  if (/Macro|Effect/.test(p) || /macro|effect|program|sound|auto/i.test(n)) return "effect";
  if (/Speed|SlowToFast|FastToSlow/.test(p) || /speed/i.test(n)) return "speed";
  return "other";
}

/** A range a channel rests on (no function, open, closed, stop, off), by its QLC+ preset or its name. */
const isNeutral = (name: string, preset: string) =>
  /^(NoFunction|ShutterOpen|ShutterClose|PrismEffectOff|RotationStop|LampOn|LampOff)$/.test(preset) || /^(no function|nothing|off|open|closed?|blackout|stop)$/i.test(name);

/** The range a strobe channel opens its shutter with, by its QLC+ preset or its name. */
export const isShutterOpen = (c: { name: string; preset?: string }): boolean => /ShutterOpen/.test(c.preset ?? "") || /^(shutter )?open$/i.test(c.name);

/** Modes where a native QLC+ capability alias can change the meaning of a DMX slot. */
export function capabilityAliasModes(modeNames: Iterable<string>, aliases: Iterable<string | undefined>): Set<string> {
  const modes = new Set(modeNames);
  const affected = new Set<string>();
  for (const alias of aliases) {
    if (!alias || !modes.has(alias)) return modes;
    affected.add(alias);
  }
  return affected;
}

/**
 * A range that resets the fixture: « reset », « resets » or « resetting » as a whole word (never
 * « Preset 1 », « Colour presets », « No reset », nor a setting switched off: « Tilt reset off »,
 * « Reset P/T fade off »), or a QLC+ Reset* preset the names confirm. The preset alone is
 * unreliable: QLC+ definitions put ResetAll on « No function », « Nothing », « Shutdown », « Adjust
 * motor » or « Enable blackout while pan/tilt move », and ResetEffects on a whole « Motor speed »
 * channel. With a preset, the range's name must say reset (« Resetall » glued included, and typos
 * the preset vouches for: « Resest all », « Rest pan/tilt »), home, restore or init, or be nothing
 * but what is reset (« All », « Pan/Tilt », « Motors »); or the channel's name says reset (« Reset »,
 * « Special functions, reset ») and the range is neither a resting one nor a speed (« (Above 200
 * Shortly) », « PAN/TILT movement »). A wrong tag the names cannot tell is a limit
 * (docs/specs/rules-limits.md).
 */
function isResetCapability(name: string, preset?: string, channel?: string): boolean {
  if (/\breset\s*off\b|\breset\b.*\bfade\s*(off|on)\b/i.test(name)) return false;
  if (/\breset(s|ting)?\b/i.test(name)) return !/\bno[ -]?reset(s|ting)?\b/i.test(name);
  const p = preset ?? "";
  if (!/^Reset/.test(p)) return false;
  const n = name.trim();
  if (/\breset|\bres+e?s?t\b|\bhome\b|\brestor|\binit/i.test(n) || /^(all|pan|tilt|motors?|all motors|pan\s*[/&,]?\s*tilt|p\s*\/\s*t)$/i.test(n)) return true;
  return channel !== undefined && /\breset/i.test(channel) && n !== "" && !isNeutral(n, p) && !/speed|\b(unused|not used|reserved|no effect|sounds?|lamps?|fans?)\b|\bauto(matic)?\b/i.test(n);
}

/**
 * Deduces a range's tags from its name and QLC+ preset (and its channel's name, for a Reset*
 * preset); the user can correct them later. A colour slot's preset (ColorMacro, ColorDoubleMacro) does not make
 * it a built-in macro: only its name, or its channel's name, can.
 */
export function capabilityTags(name: string, preset?: string, channel?: string): CapabilityTag[] {
  const tags = new Set<CapabilityTag>();
  const haystack = `${name} ${preset ?? ""}`;
  if (/sound|music|audio/i.test(haystack)) tags.add("soundActive");
  if (/auto(matic)?|pre-?programm|program|show\b|chase/i.test(haystack) && !/manual/i.test(haystack)) tags.add("autoProgram");
  // a colour wheel slot's preset (ColorMacro, ColorDoubleMacro) is a colour, not a built-in macro, unless its channel is
  // itself named a macro (« Color Macros » of a RGB PAR or bar: the device's own colour programs)
  const colourSlot = /^Color(Double)?Macro$/.test(preset ?? "") && !/macro/i.test(channel ?? "");
  if (/macro|built-?in/i.test(`${name} ${colourSlot ? "" : (preset ?? "")}`)) tags.add("builtinMacro");
  if (/strobe/i.test(haystack) && !/off|open/i.test(name)) tags.add("strobe");
  if (isResetCapability(name, preset, channel)) tags.add("reset");
  if (/\buv\b|ultra ?violet/i.test(haystack)) tags.add("uv");
  return [...tags];
}
