import { partsOf } from "./heads.js";
import { capabilityKind, type FixtureCapability, type FixtureChannel, type FixtureDefinition, type FixtureMode } from "./qxf-import.js";

interface ChannelDescription {
  offset: number;
  name: string;
  attribute: FixtureChannel["attribute"];
  color?: NonNullable<FixtureChannel["color"]>;
}

type NamedRange = Pick<FixtureCapability, "min" | "max" | "name">;

export interface ModePreview {
  name: string;
  channels: (ChannelDescription & { zones: number[]; ranges: (NamedRange & { kind: ReturnType<typeof capabilityKind> })[] })[];
}

/** DMX order and channel information as used by both the patch and the library preview. */
export function modeChannels(def: FixtureDefinition, mode: FixtureMode): (ChannelDescription & { capabilities: readonly FixtureCapability[] })[] {
  return mode.channels.map((name, offset) => {
    const channel = def.channels.get(name);
    return {
      offset,
      name,
      attribute: channel?.attribute ?? "other",
      ...(channel?.color ? { color: channel.color } : {}),
      capabilities: channel?.capabilities ?? [],
    };
  });
}

const namedRange = ({ min, max, name }: FixtureCapability): NamedRange => ({ min, max, name });

export const namedRanges = (capabilities: readonly FixtureCapability[]): NamedRange[] => capabilities.map(namedRange);

/** Heads declared in the definition or deduced by the same code as in the patched fixture. */
export function modePreview(def: FixtureDefinition, mode: FixtureMode): ModePreview {
  const zonesByOffset = new Map<number, number[]>();
  const { parts } = partsOf(def, mode);
  parts.forEach(({ offsets }, index) => {
    for (const offset of new Set(offsets)) {
      const zones = zonesByOffset.get(offset);
      if (zones) zones.push(index + 1);
      else zonesByOffset.set(offset, [index + 1]);
    }
  });
  return {
    name: mode.name,
    channels: modeChannels(def, mode).map(({ capabilities, ...channel }) => ({
      ...channel,
      zones: zonesByOffset.get(channel.offset) ?? [],
      ranges: capabilities.map((capability) => ({ ...namedRange(capability), kind: capabilityKind(capability) })).sort((a, b) => a.min - b.min),
    })),
  };
}
