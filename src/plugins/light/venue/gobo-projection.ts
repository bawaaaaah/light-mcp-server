/** Tables shared by all fixtures using a channel. Frame encoding reads only final DMX bytes. */
import { activeRange } from "./active-function.js";
import { isOpenName } from "./color-wheel.js";
import type { GoboImageKey } from "./gobo-image.js";
import type { RangeArtwork } from "./gobo-reference.js";
import { capabilityKind } from "./qxf-capabilities.js";
import { isPicturePreset } from "./qxf-resource.js";
import type { FixtureCapability, FixtureChannel } from "./qxf-import.js";

export type GoboSlots = readonly (GoboImageKey | undefined)[];
export interface GoboWheel {
  offset: number;
  slots: GoboSlots;
}

const rotationControlWords = new Set([
  "gobo", "wheel", "rotation", "direction", "cw", "ccw", "clockwise", "counterclockwise", "anticlockwise",
  "counter", "anti", "forward", "forwards", "backwards", "reverse", "speed", "slow", "fast", "from", "to", "continuous", "no", "stop",
]);

/** Only whole labels for empty positions or controls. A named pattern may rotate or shake. */
function isEmptyOrControl(name: string): boolean {
  const words = name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  if (/^(?:no gobo|sans gobo|gobo off|open gobo)$/.test(words)) return true;
  const slot = words.replace(/^gobo (?:\d+ )?/, "");
  const opening = slot.replace(/\bshake\b/g, "").replace(/\b(?:hole|empty(?: position| slot)?)\b/g, "open");
  if (isOpenName(opening)) return true;
  const tokens = words.split(" ");
  return tokens.includes("rotation") && tokens.every(word => rotationControlWords.has(word));
}

export function goboSlots(channel: FixtureChannel, group: string, preset: string, artwork: ReadonlyMap<FixtureCapability, RangeArtwork>): GoboSlots | undefined {
  if (channel.fine) return;
  // QLCChannel::Preset identifies the channel even without a Group. GoboIndex controls angle.
  const explicit = preset !== "" && preset !== "Custom";
  if (explicit && preset !== "GoboWheel") return;
  if (!explicit && channel.attribute !== "other" && channel.attribute !== "effect") return;
  const declaredWheel = explicit || group === "Gobo" || /gobo/i.test(channel.name);
  const assets = new Map<FixtureCapability, GoboImageKey>();
  for (const cap of channel.capabilities) {
    const asset = artwork.get(cap)?.asset;
    if (!asset) continue;
    const kind = capabilityKind(cap);
    // GenericPicture can also illustrate an unrelated effect. A legacy untyped wheel can
    // name a shape ("Star") without repeating its channel's gobo classification.
    const onWheel = declaredWheel || (kind === "gobo" && cap.preset !== "GenericPicture");
    const active = kind === "gobo" || kind === "other";
    if (onWheel && active && !isEmptyOrControl(cap.name) && (!cap.preset || isPicturePreset(cap.preset))) assets.set(cap, asset);
  }
  if (!assets.size) return undefined;
  // Overlapping ranges follow the rule of the active function (activeRange): the range that starts highest, then
  // the narrowest, then the first declared. A neutral or unillustrated winner leaves the byte empty.
  const slots = new Array<GoboImageKey | undefined>(256);
  for (let value = 0; value < 256; value++) {
    const winner = activeRange(channel.capabilities, value);
    slots[value] = winner && assets.get(winner);
  }
  return slots.some(Boolean) ? slots : undefined;
}

export function projectedGobo(wheels: readonly GoboWheel[], buffer: Uint8Array, base: number): GoboImageKey | undefined {
  for (const wheel of wheels) {
    const value = buffer[base + wheel.offset];
    const asset = value === undefined ? undefined : wheel.slots[value];
    if (asset) return asset;
  }
  return undefined;
}
