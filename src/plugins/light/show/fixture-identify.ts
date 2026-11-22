import { plainColour } from "../venue/heads.js";
import { capabilityKind, describesMachine, GENERIC_DIMMER } from "../venue/qxf-import.js";
import type { FixtureCapability, FixtureChannel } from "../venue/qxf-import.js";
import type { ResolvedFixture, Venue } from "../venue/venue.js";

export const IDENTIFY_MS = 1000;
const IDENTIFY_LEVEL = 64;
const LIGHT_TYPES = /^(moving head|scanner|color changer|colour changer|led bar|wash|spot|par)(?: \(pixels?\))?$/i;
const UNSUITABLE = /laser|strob|relay|switch pack|blinder|ultraviole?t|\buv\b/i;
const STATIC_COLOR = /^(?:red|green|blue|white)(?: \+ (?:red|green|blue|white))*$/i;
const VISIBLE = new Set(["red", "green", "blue", "white", "warmWhite", "coldWhite"]);

function continuous(channel: FixtureChannel, kind: "intensity" | "colour"): boolean {
  if (channel.fine || channel.tags.length || UNSUITABLE.test(channel.name)) {
    return false;
  }
  // A preset channel often has no explicit ranges. With ranges, only an uninterrupted
  // full-scale optical level qualifies. A channel's Intensity group alone is insufficient.
  if (!channel.capabilities.length) {
    return true;
  }
  const [range] = channel.capabilities;
  return channel.capabilities.length === 1 && range.min === 0 && range.max === 255 &&
    (capabilityKind(range) === kind || /^(?:(?:master )?(?:dimmer|intensity)|(?:red|green|blue|white))(?:\s+0\s*[-–]\s*100\s*%)?$/i.test(range.name.trim()));
}

export interface IdentifyLight {
  fixture: ResolvedFixture;
  light: number[];
  colours: number[];
  steadiness: { offset: number; ranges: FixtureCapability[] }[];
}

export function identifyLight(fixture: ResolvedFixture): IdentifyLight | undefined {
  const { def, mode } = fixture;
  const names = `${def.type} ${def.model} ${mode.name}`;
  if (def === GENERIC_DIMMER || !LIGHT_TYPES.test(def.type) || UNSUITABLE.test(names) ||
    describesMachine(names, def.channels) || mode.capabilityAliases) {
    return undefined;
  }
  const dimmers: number[] = [];
  const colours: number[] = [];
  const steadiness: IdentifyLight["steadiness"] = [];
  for (const [offset, name] of mode.channels.entries()) {
    const channel = def.channels.get(name);
    if (!channel || channel.tags.includes("machine")) {
      return undefined;
    }
    const shutter = channel.attribute === "strobe" || channel.tags.includes("strobe") ||
      channel.capabilities.some(range => capabilityKind(range) === "strobe");
    if (shutter ||
      channel.tags.includes("autoProgram") || channel.tags.includes("soundActive") || channel.tags.includes("builtinMacro")) {
      const ranges = channel.capabilities.filter(range => {
        const text = range.name.trim();
        const safe = shutter
          ? range.preset === "ShutterOpen" || /^(?:shutter open|open|strobe off|no strobe(?:\s*\/\s*open)?)$/i.test(text)
          : /^(manual(?: control)?|no function|off)$/i.test(text) || STATIC_COLOR.test(text);
        return safe && !range.tags.length && !channel.capabilities.some(other => other !== range && other.min <= range.max && other.max >= range.min);
      });
      if (!ranges.length) {
        return undefined;
      }
      steadiness.push({ offset, ranges });
    } else if (channel.attribute === "intensity") {
      if (!channel.fine && !continuous(channel, "intensity")) {
        return undefined;
      }
      if (!channel.fine) {
        dimmers.push(offset);
      }
    } else if (channel.attribute === "color") {
      if (channel.fine) {
        continue;
      }
      const colour = plainColour(channel);
      if (!colour || !VISIBLE.has(colour) || !continuous(channel, "colour")) {
        return undefined;
      }
      colours.push(offset);
    }
  }
  // A mode with colour channels requires a proven visible component. Optical-only moving heads
  // may have a dimmer and a colour wheel, which stays where the show put it.
  if ((!colours.length && !fixture.lampOnly) || (!dimmers.length && !colours.length)) {
    return undefined;
  }
  return { fixture, light: dimmers.length ? dimmers : colours, colours: dimmers.length ? colours : [], steadiness };
}

export function isolatedLight(venue: Venue, { fixture }: IdentifyLight): boolean {
  const { id, universe, address } = fixture.patch;
  const end = address + fixture.mode.channels.length - 1;
  if (end > 512) {
    return false;
  }
  // Include absent fixtures and twins. An unresolved fixture has no trustworthy footprint.
  return !venue.patchRanges(true).some(other => other.id !== id && other.universe === universe &&
    other.address <= end && (other.unknown || other.address + other.channels - 1 >= address));
}

export function isSteadyLight(light: IdentifyLight, buffer: Uint8Array): boolean {
  return light.steadiness.every(({ offset, ranges }) => {
    const value = buffer[light.fixture.patch.address - 1 + offset];
    return value !== undefined && ranges.some(({ min, max }) => value >= min && value <= max);
  });
}

export function paintIdentification(light: IdentifyLight, buffer: Uint8Array, intensity: number): boolean {
  const level = Math.round(IDENTIFY_LEVEL * intensity);
  if (level === 0) {
    return false;
  }
  const address = light.fixture.patch.address - 1;
  for (const offset of light.light) {
    const index = address + offset;
    buffer[index] = Math.max(buffer[index] ?? 0, level);
  }
  for (const offset of light.colours) {
    const index = address + offset;
    buffer[index] = Math.max(buffer[index] ?? 0, IDENTIFY_LEVEL);
  }
  return true;
}

export function identificationVisible(light: IdentifyLight, existing: Uint8Array, preview: Uint8Array): boolean {
  const address = light.fixture.patch.address - 1;
  const increased = (offset: number) => (preview[address + offset] ?? 0) > (existing[address + offset] ?? 0);
  const lit = (offset: number) => Boolean(preview[address + offset]);
  const brighter = light.light.some(increased);
  if (!light.colours.length) {
    return brighter;
  }
  return (brighter && light.colours.some(lit)) || (light.light.some(lit) && light.colours.some(increased));
}
