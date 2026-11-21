import { capabilityKind } from "./qxf-capabilities.js";
import type { FixtureCapability, FixtureChannel } from "./qxf-import.js";

/** An inactive range must explicitly name inactivity on this output. Generic neutral ranges also
 * include such functions as Lamp on and Shutter open, which do not establish machine inactivity. */
function inactive(capability: FixtureCapability, channel: string): boolean {
  if (capability.tags.includes("machine") || capability.tags.includes("reset")) return false;
  if (capability.preset === "NoFunction") return true;
  const label = capability.name.trim().toLowerCase();
  const output = channel.trim().toLowerCase();
  return /^(no function|nothing|off|stop|closed?)$/.test(label) ||
    label === output + " off" || label === output + " stop";
}

/** Machine tags cover the output's working ranges heuristically, including some undocumented slots. */
function activatesMachine(capability: FixtureCapability): boolean {
  if (!capability.tags.includes("machine") || capability.tags.includes("reset")) return false;
  const kind = capabilityKind(capability);
  if (kind === "neutral" || kind === "maintenance") return false;
  const name = capability.name.trim();
  return /\p{L}/u.test(name) &&
    !/\b(reserved|unused|undefined|disabled|unassigned)\b|^n\/?a$|\bnot[ -]+(used|assigned|applicable)\b|\bno[ -]+(function|effect|operation)\b/i.test(name);
}

/** A saved request can be described when its byte selects exactly one machine range, and there is
 * an explicit inactivity range on the same channel with no competing meaning. */
export function activeMachineRange(channel: FixtureChannel, value: number): FixtureCapability | undefined {
  const matching = channel.capabilities.filter((capability) => value >= capability.min && value <= capability.max);
  const active = matching[0];
  if (matching.length !== 1 || !active || !activatesMachine(active)) return undefined;
  const hasInactive = channel.capabilities.some((capability) =>
    inactive(capability, channel.name) && !channel.capabilities.some((other) =>
      other !== capability && other.min <= capability.max && capability.min <= other.max));
  return hasInactive ? active : undefined;
}
