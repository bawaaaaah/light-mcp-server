/** An operator's observation of a fixture personality. No device I/O. */
import { createHash } from "node:crypto";
import { say } from "../../../core/lang.js";
import { UNIVERSE_SLOTS, type PatchedRange } from "./patch-check.js";
import type { FixtureDefinition, FixtureMode } from "./qxf-import.js";
import type { ChangeEvent } from "../data/store.js";
import type { PatchedFixture, ResolvedFixture } from "./venue.js";

/** This patch write changes only the operator's observation and leaves live output alone. */
export function isPhysicalModeObservation(e: ChangeEvent): boolean {
  return e.collection === "fixtures" && e.kind === "put" && e.field === "physicalModeSignature";
}

export interface ResolvedPhysicalMode {
  status: "confirmed" | "unconfirmed";
  manufacturer: string;
  model: string;
  mode: string;
  channels: number;
  signature: string;
  nextFreeAddress: number | null;
}
export type PhysicalMode = ResolvedPhysicalMode | { status: "unavailable" };
export type UnconfirmedMode = ResolvedPhysicalMode & { id: string; message: string };

/** First free single slot after each footprint. A missing definition may occupy its universe's tail. */
export function nextFreeAddresses(ranges: readonly PatchedRange[]): Map<string, number | null> {
  const universes = new Map<number, PatchedRange[]>();
  for (const range of ranges) {
    const group = universes.get(range.universe);
    if (group) group.push(range);
    else universes.set(range.universe, [range]);
  }
  const result = new Map<string, number | null>();
  for (const group of universes.values()) {
    const occupied = new Uint8Array(UNIVERSE_SLOTS + 1);
    for (const range of group) {
      const end = range.unknown ? UNIVERSE_SLOTS + 1 : range.address + Math.max(1, range.channels);
      occupied.fill(1, range.address, end);
    }
    const free = new Uint16Array(UNIVERSE_SLOTS + 2);
    for (let address = UNIVERSE_SLOTS; address >= 1; address--) free[address] = occupied[address] ? free[address + 1]! : address;
    for (const range of group) result.set(range.id, free[range.address + Math.max(1, range.channels)] || null);
  }
  return result;
}

export function physicalModeSignature(venue: string, id: string, def: FixtureDefinition, mode: FixtureMode): string {
  const layout = mode.channels.map(name => {
    const channel = def.channels.get(name);
    return [name, channel?.attribute, channel?.color, channel?.fine ?? false];
  });
  return createHash("sha256").update(JSON.stringify([venue, id, def.manufacturer, def.model, mode.name, layout])).digest("hex");
}

export function physicalMode(venue: string, patch: PatchedFixture, resolved: ResolvedFixture | { error: string }, nextFreeAddress: number | null): PhysicalMode {
  if ("error" in resolved || !resolved.mode.channels.length) return { status: "unavailable" };
  const { def, mode } = resolved;
  const signature = physicalModeSignature(venue, patch.id, def, mode);
  return { status: patch.physicalModeSignature === signature ? "confirmed" : "unconfirmed", manufacturer: def.manufacturer, model: def.model,
    mode: mode.name, channels: mode.channels.length, signature, nextFreeAddress };
}

export function unconfirmedModeNote(fixture: PatchedFixture, observation: PhysicalMode): UnconfirmedMode[] {
  if (observation.status !== "unconfirmed") return [];
  const { mode, channels, nextFreeAddress } = observation;
  const next = nextFreeAddress === null ? say("aucune adresse suivante libre établie", "no next free address established") :
    say(`prochaine adresse libre U${fixture.universe}.${nextFreeAddress}`, `next free address U${fixture.universe}.${nextFreeAddress}`);
  return [{ ...observation, id: fixture.id, message: say(
    `« ${fixture.name} » : vérifier le mode « ${mode} » sur l’appareil (${channels} canaux, ${next}).`,
    `“${fixture.name}”: check mode “${mode}” on the fixture (${channels} channels, ${next}).`) }];
}
