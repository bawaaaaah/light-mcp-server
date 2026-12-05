/**
 * QLC+ fixture definition (.qxf) import → internal fixture model (aligned on OFL ideas:
 * channels with typed attributes and capabilities, modes with heads = cells).
 * Pure: takes the XML text.
 */
import { XMLParser, type EntityDecoderOptions } from "fast-xml-parser";
import { capabilityHz, effectiveCapabilityResource, isHexColor, isPicturePreset, readImageInstruction, IMAGE_INSTRUCTION, type CapabilityResource } from "./qxf-resource.js";
import { goboSlots, type GoboSlots } from "./gobo-projection.js";
import { managedGoboKey, type RangeArtwork } from "./gobo-reference.js";
import { scan, childrenNamed } from "./qxf-xml.js";
import { decodeXmlReferences } from "./definition-files.js";
import { GENERIC_DIMMER_NAMES, sameName } from "./names.js";
import { capabilityAliasModes, capabilityKind, capabilityTags, type CapabilityTag } from "./qxf-capabilities.js";

export type ColorComponent = "red" | "green" | "blue" | "white" | "amber" | "uv" | "cyan" | "magenta" | "yellow" | "lime" | "warmWhite" | "coldWhite";

export { CAPABILITY_KINDS, capabilityKind, capabilityTags, type CapabilityKind, type CapabilityTag } from "./qxf-capabilities.js";

export interface FixtureCapability {
  min: number;
  max: number;
  name: string;
  preset?: string;
  /** Colour of a wheel slot ("#rrggbb"), from QLC+'s Res1 / Color attribute. */
  color?: string;
  /** Second colour of a split wheel slot ("#rrggbb", QLC+'s ColorDoubleMacro: Res2 / Color2). */
  color2?: string;
  /** Strobe frequency from min to max of the range, in Hz, when the definition gives it (StrobeFreqRange, StrobeFrequency). */
  hz?: [number, number];
  tags: CapabilityTag[];
}

export interface FixtureChannel {
  name: string;
  /** Normalised meaning used by the engine. */
  attribute: "intensity" | "color" | "colorWheel" | "pan" | "tilt" | "strobe" | "effect" | "speed" | "maintenance" | "other";
  color?: ColorComponent;
  fine?: boolean;
  /** Declared as the master dimmer (QLC+ preset IntensityMasterDimmer): the one that carries the light beside per-cell dimmers. */
  master?: boolean;
  capabilities: FixtureCapability[];
  tags: CapabilityTag[];
  /** A lens zoom channel and which way it opens as the value grows (BeamZoomSmallBig / BigSmall). */
  zoom?: "opens" | "closes";
}

export interface FixtureMode {
  name: string;
  channels: string[]; // channel names, by DMX offset
  /** Cells: each head lists the DMX offsets of its channels. */
  heads: number[][];
  /** A capability alias in the source can change the function of a physical slot in this mode. */
  capabilityAliases?: true;
  /** Pan/tilt travel in degrees (mode-specific physical section, else the fixture's). */
  panMax?: number;
  tiltMax?: number;
  /** Beam opening in degrees (<Lens DegreesMax>, the widest of a zoom). */
  beamAngle?: number;
  /** The narrowest of a zoom (<Lens DegreesMin>), when it differs. */
  beamAngleMin?: number;
}

export interface FixtureDefinition {
  manufacturer: string;
  model: string;
  type: string;
  channels: Map<string, FixtureChannel>;
  modes: FixtureMode[];
  panMax?: number;
  tiltMax?: number;
  beamAngle?: number;
  beamAngleMin?: number;
}

const ARRAYS = new Set(["Alias", "Channel", "Capability", "Mode", "Head"]);
/**
 * The most characters a document's own entities may add to it, over all its texts and attributes (the XML library's
 * default `maxExpandedLength`, which a custom decoder replaces): a few kilobytes of repeated references would otherwise
 * build hundreds of millions of characters on the thread that sends the DMX. A reference that does not grow (every
 * numeric one, the five of XML) counts nothing.
 */
const MAX_ENTITY_GROWTH = 100_000;
/**
 * The parser's entity decoder: the five XML entities, the numeric character references (a Latin-1 file holds a letter
 * outside Latin-1 as `&#x175;`, library.duplicate writes one) and a DOCTYPE's own entities — never HTML's named ones
 * (`&deg;` stays as written). The same function as the export's name comparison (definition-files.ts). What the
 * declared entities add is counted per document (the parser calls `reset` at the start of each one).
 */
function entityDecoder(entitiesRead?: (value: Record<string, string>) => void): EntityDecoderOptions {
  let declared: Record<string, string> = {};
  let growth = 0;
  // `decodeXmlReferences` reads one declared entity per reference it expands: refused there, before the text is built
  const counted = (): Record<string, string> => new Proxy(declared, {
    get: (entities, name: string) => {
      const value = Object.hasOwn(entities, name) ? entities[name] : undefined;
      if (value !== undefined) growth += Math.max(0, value.length - (name.length + 2));
      if (growth > MAX_ENTITY_GROWTH) throw new Error(`QLC+ fixture definition: entity expansion over ${MAX_ENTITY_GROWTH} characters`);
      return value!;
    },
  });
  return {
    setExternalEntities: (entities) => void (declared = { ...declared, ...entities }),
    addInputEntities: (entities) => {
      declared = { ...declared, ...entities };
      entitiesRead?.(declared);
    },
    reset: () => {
      declared = {};
      growth = 0;
    },
    decode: (value) => decodeXmlReferences(value, counted()),
    setXmlVersion: () => undefined,
  };
}

const makeParser = (entitiesRead?: (value: Record<string, string>) => void, trimValues = true) => new XMLParser({
  trimValues,
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  textNodeName: "#text",
  parseTagValue: false,
  entityDecoder: entityDecoder(entitiesRead),
  isArray: (name) => ARRAYS.has(name),
});

const parser = makeParser();
const resourceParser = makeParser(undefined, false);

const PRESET_COLORS: Record<string, ColorComponent> = {
  IntensityRed: "red",
  IntensityGreen: "green",
  IntensityBlue: "blue",
  IntensityWhite: "white",
  IntensityAmber: "amber",
  IntensityUV: "uv",
  IntensityCyan: "cyan",
  IntensityMagenta: "magenta",
  IntensityYellow: "yellow",
  IntensityLime: "lime",
  IntensityWarmWhite: "warmWhite",
  IntensityColdWhite: "coldWhite",
  IntensityRedFine: "red",
  IntensityGreenFine: "green",
  IntensityBlueFine: "blue",
  IntensityWhiteFine: "white",
};
const NAME_COLORS: [RegExp, ColorComponent][] = [
  [/\b(uv|ultra ?violet)\b/i, "uv"],
  [/\bwarm ?white\b/i, "warmWhite"],
  [/\bcold ?white\b/i, "coldWhite"],
  [/\bred\b/i, "red"],
  [/\bgreen\b/i, "green"],
  [/\bblue\b/i, "blue"],
  [/\bwhite\b/i, "white"],
  [/\bamber\b/i, "amber"],
  [/\bcyan\b/i, "cyan"],
  [/\bmagenta\b/i, "magenta"],
  [/\byellow\b/i, "yellow"],
  [/\blime\b/i, "lime"],
];

/** The strobe frequency (Hz) a value sets, when its capability says; undefined otherwise. */
export function strobeHz(v: number, ch: FixtureChannel): number | undefined {
  const cap = ch.capabilities.find((c) => c.hz && v >= c.min && v <= c.max);
  if (!cap?.hz) return undefined;
  const [h1, h2] = cap.hz;
  return cap.max === cap.min ? h1 : h1 + ((v - cap.min) / (cap.max - cap.min)) * (h2 - h1);
}

function text(node: unknown): string {
  if (node === undefined || node === null) return "";
  if (typeof node === "string") return node.trim();
  if (typeof node === "object") return "#text" in node ? text(node["#text"]) : "";
  return typeof node === "number" || typeof node === "boolean" ? String(node) : "";
}

/**
 * A machine's output named as such: QLC+ definitions often give a hazer's « Fog Output », a bubble
 * machine's « Bubble Output » or its « Fan » the IntensityDimmer preset. Read as dimmers, they would
 * go to full with every colour painted on the machine's LEDs: they only move by raw channels.
 */
const MACHINE_OUTPUT = /\b(fog|haze|hazer|smoke|bubbles?|fan|fluid|pump|snow|foam|confetti|flames?|fire|sparks?|sparkular|co2|mist|blower|heater|valve)\b/i;
/** Words that only a machine's output bears; « fan » or « pump » may also be a light's cooling. */
const MACHINE_ONLY = /\b(fog|haze|hazer|smoke|bubbles?|snow|foam|confetti|flames?|sparkular|co2)\b/i;
/** A machine by its QLC+ type or its model. */
const MACHINE_TYPE = /hazer|smoke|fog|bubble|snow|flame|confetti|co2|\bfan\b/i;
/** On a machine only: its output under a plain name (a CO2 jet's « Output » valve, a fan, a pump). */
const MACHINE_PART = /\b(fan|pump|blower|heater|valve|fluid|mist|output|jet|shot|blast|fire)\b/i;

/**
 * A level: one range, or ranges that are all intensity (« dimmer 0-100 % », « off »). An Intensity
 * channel cut into functions (« 0-63 RGBW chase, 64-127 colour presets… », « stop / trigger / loop »)
 * selects a mode: at full it would put a bar in its sound mode.
 *
 * Its counterpart for colour channels is `colourCeiling` (heads.ts): a laser, or a colour channel whose range from 0
 * is a function, is no colour; any other is painted, capped below its functions. Two rules on purpose: this one,
 * applied to a colour channel, would reject valid colours cut into several plain ranges.
 */
const isLevel = (caps: { name: string; preset?: string }[]) =>
  caps.length <= 1 || caps.every((c) => /^Intensity/.test(c.preset ?? "") || /intensit|dimm|level|bright|fade|0\s*[-–]\s*100|%|^(off|blackout|closed?|no function|transparent|0)$/i.test(c.name.trim()));

function channelFrom(node: Record<string, unknown>): FixtureChannel {
  const name = String(node["@_Name"]);
  const preset = node["@_Preset"] as string | undefined;
  const group = text(node.Group);
  const colourNode = text(node.Colour);
  const capabilities: FixtureCapability[] = ((node.Capability as Record<string, unknown>[] | undefined) ?? []).map((c) => {
    const capName = text(c);
    const capPreset = c["@_Preset"] as string | undefined;
    const hex = isPicturePreset(capPreset) ? undefined : [c["@_Res1"], c["@_Res"], c["@_Color"]].find(isHexColor);
    // a split slot's second colour: Res2 in QLC+ 4.12+, Color2 before (Res2 also carries a strobe's top frequency: a number)
    const hex2 = hex ? [c["@_Res2"], c["@_Color2"]].find(isHexColor) : undefined;
    const hz = capabilityHz(capPreset, c["@_Res1"], c["@_Res2"]);
    return { min: Number(c["@_Min"]), max: Number(c["@_Max"]), name: capName, preset: capPreset, ...(hex ? { color: hex.toLowerCase() } : {}), ...(hex2 ? { color2: hex2.toLowerCase() } : {}), ...(hz ? { hz } : {}), tags: capabilityTags(capName, capPreset, name) };
  });

  let attribute: FixtureChannel["attribute"] = "other";
  let color: ColorComponent | undefined;
  if (preset && PRESET_COLORS[preset]) {
    attribute = "color";
    color = PRESET_COLORS[preset];
  } else if (preset && /^Intensity(Master)?Dimmer/.test(preset)) attribute = "intensity";
  else if (preset && /^Position(Pan)/.test(preset)) attribute = "pan";
  else if (preset && /^Position(Tilt)/.test(preset)) attribute = "tilt";
  else if (group === "Intensity") {
    const c = colourNode ? NAME_COLORS.find(([re]) => re.test(colourNode))?.[1] : NAME_COLORS.find(([re]) => re.test(name))?.[1];
    if (c) {
      attribute = "color";
      color = c;
    } else attribute = "intensity";
  } else if (group === "Colour") attribute = "colorWheel";
  else if (group === "Pan") attribute = "pan";
  else if (group === "Tilt") attribute = "tilt";
  else if (group === "Shutter") attribute = "strobe";
  else if (group === "Effect") attribute = "effect";
  else if (group === "Speed") attribute = "speed";
  else if (group === "Maintenance") attribute = "maintenance";
  if (attribute === "intensity" && (MACHINE_OUTPUT.test(name) || !isLevel(capabilities))) attribute = "effect";

  const tags = new Set<CapabilityTag>(capabilities.flatMap((c) => c.tags));
  if (attribute === "strobe") tags.add("strobe");
  if (color === "uv") tags.add("uv");
  const zoom = preset === "BeamZoomSmallBig" ? "opens" : preset === "BeamZoomBigSmall" ? "closes" : undefined;
  const groupNode = node.Group;
  const fineByte = typeof groupNode === "object" && groupNode !== null && "@_Byte" in groupNode && Number(groupNode["@_Byte"]) === 1;
  return { name, attribute, color, fine: /Fine$/.test(preset ?? "") || /fine/i.test(name) || fineByte, ...(preset === "IntensityMasterDimmer" ? { master: true } : {}), capabilities, tags: [...tags], ...(zoom ? { zoom } : {}) };
}

/** PanMax / TiltMax (<Focus>) and the beam opening (<Lens>: its widest, and its narrowest for a zoom) of a <Physical> section, when present. */
function physicalOf(node: unknown): { panMax?: number; tiltMax?: number; beamAngle?: number; beamAngleMin?: number } {
  const physical = node as Record<string, Record<string, unknown>> | undefined;
  const num = (v: unknown) => (v !== undefined && Number(v) > 0 ? Number(v) : undefined);
  const panMax = num(physical?.Focus?.["@_PanMax"]);
  const tiltMax = num(physical?.Focus?.["@_TiltMax"]);
  const beamAngle = num(physical?.Lens?.["@_DegreesMax"]) ?? num(physical?.Lens?.["@_DegreesMin"]);
  const narrowest = num(physical?.Lens?.["@_DegreesMin"]);
  const beamAngleMin = beamAngle && narrowest && narrowest < beamAngle ? narrowest : undefined;
  return { ...(panMax ? { panMax } : {}), ...(tiltMax ? { tiltMax } : {}), ...(beamAngle ? { beamAngle } : {}), ...(beamAngleMin ? { beamAngleMin } : {}) };
}

/** QXF evidence that a definition is a machine, even when its selected mode has only LEDs. */
export function describesMachine(kind: string, channels: ReadonlyMap<string, FixtureChannel>): boolean {
  return MACHINE_TYPE.test(kind) || [...channels.keys()].some(name => MACHINE_ONLY.test(name));
}

/**
 * A machine's outputs are tagged « machine », so a rule can forbid them (« the AI never fires the
 * CO2 »): fog, haze, bubbles, flames… anywhere; a fan, a pump, a valve or a plain « Output » only on
 * a machine (a hazer or a CO2 jet by its type or model, or a fixture with one of those outputs) —
 * on a light, a fan is its cooling, never to stop. Its working ranges are tagged, or the whole channel when the definition gives none.
 */
function tagMachineOutputs(channels: Map<string, FixtureChannel>, kind: string): void {
  const machine = describesMachine(kind, channels);
  const resting = (c: FixtureCapability) => capabilityKind(c) === "neutral" || /\b(off|stop|closed?)\b|no function/i.test(c.name);
  for (const ch of channels.values()) {
    if (ch.attribute === "maintenance" || ch.attribute === "color" || !(MACHINE_ONLY.test(ch.name) || (machine && (MACHINE_OUTPUT.test(ch.name) || MACHINE_PART.test(ch.name))))) continue;
    if (!ch.capabilities.length) ch.capabilities.push({ min: 0, max: 255, name: ch.name, tags: [] });
    for (const c of ch.capabilities) if (!resting(c)) c.tags = [...c.tags, "machine"];
    ch.tags = [...new Set([...ch.tags, "machine" as const])];
  }
}

function qxfRoot(xml: string, reader: XMLParser): Record<string, unknown> {
  const root = (reader.parse(xml) as { FixtureDefinition?: Record<string, unknown> }).FixtureDefinition;
  if (!root) throw new Error("not a QLC+ fixture definition");
  return root;
}

export type QxfCapabilityResource = (CapabilityResource | { kind: "artwork"; value: string }) & {
  channel: string;
  /** Occurrence of this channel name: some legacy definitions repeat names. */
  occurrence: number;
  index: number;
};

/** QLC+ gives legacy Res precedence over Res1. Compare the effective typed value even when the
 * engine imports a different field, and retain the exact spelling of opaque resources. */
function* positionedResources(xml: string, displayOnly: boolean): Generator<{ channelIndex: number; slot: QxfCapabilityResource }> {
  const root = qxfRoot(xml, resourceParser);
  let positions;
  if (xml.includes(`<?${IMAGE_INSTRUCTION}`)) {
    try {
      positions = scan(xml).find((node) => node.name === "FixtureDefinition");
    } catch (error) {
      // A malformed extension cannot disable a fixture the DMX reader already accepted.
      if (!displayOnly) throw error;
    }
  }
  const rows = positions && childrenNamed(positions, "Channel");
  const occurrences = new Map<string, number>();
  const channels = (root.Channel as Record<string, unknown>[] | undefined) ?? [];
  for (const [channelIndex, channel] of channels.entries()) {
    const name = String(channel["@_Name"]).trim();
    const occurrence = occurrences.get(name) ?? 0;
    occurrences.set(name, occurrence + 1);
    const caps = (channel.Capability as Record<string, unknown>[] | undefined) ?? [];
    const row = rows?.[channelIndex];
    const slots = row && childrenNamed(row, "Capability");
    for (const [index, cap] of caps.entries()) {
      const resource = effectiveCapabilityResource((key) => cap[`@_${key}`]);
      if (resource) yield { channelIndex, slot: { channel: name, occurrence, index, ...resource } };
      const instructions = slots?.[index]?.instructions;
      if (instructions) {
        let artwork;
        try {
          artwork = readImageInstruction(instructions.filter((i) => i.target === IMAGE_INSTRUCTION).map((i) => xml.slice(i.start, i.end)));
        } catch (error) {
          if (!displayOnly) throw error;
        }
        if (artwork) yield { channelIndex, slot: { channel: name, occurrence, index, kind: "artwork", value: artwork } };
      }
    }
  }
}

export function* qxfCapabilityResources(xml: string): Generator<QxfCapabilityResource> {
  for (const { slot } of positionedResources(xml, false)) yield slot;
}

// A channel or capability named "Reset" is common and does not warrant a second parse.
const mayHaveArtwork = (xml: string) => /\s(?:Res1?|Color)\s*=/.test(xml) || xml.includes(`<?${IMAGE_INSTRUCTION}`);

/** Per-slot artwork bindings, including a native QLC+ picture under an application override. */
export function qxfArtworkBindings(xml: string | undefined): Map<string, string> {
  const bindings = new Map<string, string>();
  if (xml && mayHaveArtwork(xml)) {
    for (const slot of qxfCapabilityResources(xml)) {
      if (slot.kind === "reference" || slot.kind === "artwork") {
        bindings.set(JSON.stringify([slot.channel, slot.occurrence, slot.index, slot.kind]), slot.value);
      }
    }
  }
  return bindings;
}

export function artworkBindingsChanged(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): boolean {
  return before.size !== after.size || [...after].some(([slot, ref]) => before.get(slot) !== ref);
}

function parsedDefinition(xml: string, entitiesRead?: (value: Record<string, string>) => void) {
  const root = qxfRoot(xml, entitiesRead ? makeParser(entitiesRead) : parser);
  const channels = new Map<string, FixtureChannel>();
  const nodes = (root.Channel as Record<string, unknown>[]) ?? [];
  const ordered = nodes.map(channelFrom);
  for (const channel of ordered) channels.set(channel.name, channel);
  tagMachineOutputs(channels, `${text(root.Type)} ${text(root.Model)}`);
  const modes: FixtureMode[] = ((root.Mode as Record<string, unknown>[]) ?? []).map((m) => {
    const chans = ((m.Channel as unknown[]) ?? []).map((c) => ({ n: Number((c as Record<string, unknown>)["@_Number"]), name: text(c) }));
    chans.sort((a, b) => a.n - b.n);
    const heads = ((m.Head as Record<string, unknown>[]) ?? []).map((h) => ((h.Channel as unknown[]) ?? []).map((x) => Number(text(x))));
    return { name: String(m["@_Name"]), channels: chans.map((c) => c.name), heads, ...physicalOf(m.Physical) };
  });
  const aliases = nodes.flatMap((node) => ((node.Capability as Record<string, unknown>[]) ?? [])
    .flatMap((capability) => ((capability.Alias as Record<string, unknown>[]) ?? [])
      .map((alias) => typeof alias?.["@_Mode"] === "string" ? alias["@_Mode"] : undefined)));
  if (aliases.length) {
    const affected = capabilityAliasModes(modes.map((mode) => mode.name), aliases);
    for (const mode of modes) if (affected.has(mode.name)) mode.capabilityAliases = true;
  }
  const def = { manufacturer: text(root.Manufacturer), model: text(root.Model), type: text(root.Type), channels, modes, ...physicalOf(root.Physical) };
  return { def, ordered, nodes };
}

export function parseQxf(xml: string, entitiesRead?: (value: Record<string, string>) => void): FixtureDefinition {
  return parsedDefinition(xml, entitiesRead).def;
}

interface LibraryDefinition {
  def: FixtureDefinition;
  artwork: ReadonlyMap<FixtureCapability, RangeArtwork>;
  gobos: ReadonlyMap<FixtureChannel, GoboSlots>;
}

/** Build the separate presentation index only when loading the library, from the same source bytes.
 * Nothing is attached to the engine model, whose signatures also govern structural patch changes. */
export function parseLibraryQxf(xml: string): LibraryDefinition {
  const { def, ordered, nodes } = parsedDefinition(xml);
  const gobos = new Map<FixtureChannel, GoboSlots>();
  const artwork = new Map<FixtureCapability, RangeArtwork>();
  if (mayHaveArtwork(xml)) {
    // Use the exact source ordinals on both sides. Names and even DMX boundaries can repeat in legacy QXF.
    for (const { channelIndex, slot } of positionedResources(xml, true)) {
      if (slot.kind !== "reference" && slot.kind !== "artwork") continue;
      const capability = ordered[channelIndex]?.capabilities[slot.index];
      if (!capability) continue;
      const asset = managedGoboKey(slot.value);
      // The application instruction follows the native resource and overrides it for this range.
      artwork.set(capability, { reference: slot.value, ...(asset && { asset }) });
    }
  }
  if (artwork.size) {
    for (const [i, channel] of ordered.entries()) {
      const node = nodes[i]!;
      const slots = goboSlots(channel, text(node.Group), text(node["@_Preset"]), artwork);
      if (slots) gobos.set(channel, slots);
    }
  }
  return { def, artwork, gobos };
}

export const normaliseModeName = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, "").replace(/channels?$/, "ch").replace(/ch$/, "");

/**
 * Mode names differ between QLC+ versions ("39-channel" vs "39 Channel"): compare loosely. With the
 * channel count of the workspace, a definition whose modes are named otherwise (« Standard » vs
 * « 2ch ») still matches when exactly one of its modes has that many channels.
 */
export function findMode(def: FixtureDefinition, name: string, channels?: number): FixtureMode | undefined {
  const byName = def.modes.find((m) => m.name === name) ?? def.modes.find((m) => normaliseModeName(m.name) === normaliseModeName(name));
  if (byName || channels === undefined) return byName;
  const sameCount = def.modes.filter((m) => m.channels.length === channels);
  return sameCount.length === 1 ? sameCount[0] : undefined;
}

/** Name comparison lives in names.ts (shared with the interface); kept importable from here. */
export { normaliseName, sameName } from "./names.js";

/** Most channels a QLC+ generic dimmer pack can have (its editor allows up to 512; packs stay small). */
const GENERIC_DIMMER_MAX = 64;

/**
 * QLC+'s built-in generic dimmer (manufacturer and model « Generic », mode « N Channel »): it has no
 * .qxf file, QLC+ creates it in the code. Every channel is an intensity channel.
 */
export const GENERIC_DIMMER: FixtureDefinition = {
  ...GENERIC_DIMMER_NAMES,
  type: "Dimmer",
  channels: new Map(
    Array.from({ length: GENERIC_DIMMER_MAX }, (_, i): [string, FixtureChannel] => {
      const name = `Dimmer ${i + 1}`;
      return [name, { name, attribute: "intensity", capabilities: [{ min: 0, max: 255, name: "Intensity", tags: [] }], tags: [] }];
    }),
  ),
  modes: Array.from({ length: GENERIC_DIMMER_MAX }, (_, i) => ({ name: `${i + 1} Channel`, channels: Array.from({ length: i + 1 }, (_slot, c) => `Dimmer ${c + 1}`), heads: [] })),
};

/** The definition of a model: from the loaded .qxf files, else QLC+'s built-in generic dimmer. */
export function findDefinition(defs: FixtureDefinition[], manufacturer: string, model: string): FixtureDefinition | undefined {
  const match = (d: FixtureDefinition) => sameName(d.manufacturer, manufacturer) && sameName(d.model, model);
  return defs.find(match) ?? (match(GENERIC_DIMMER) ? GENERIC_DIMMER : undefined);
}
