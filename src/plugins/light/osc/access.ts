/**
 * What an OSC sender may do (docs/specs/midi.md, « Contrôle externe : OSC »). OSC has no account and no password: a
 * level for everybody, and exceptions by IP address or range. It guards against mistakes, not against a hostile
 * machine of the network (a UDP source address can be forged).
 */
import { BlockList, isIPv4 } from "node:net";
import { z } from "zod";
import { say } from "../../../core/lang.js";
import { rightMatches } from "../../../core/auth.js";

export const OSC_LEVELS = ["none", "play", "edit", "all"] as const;
export const OscLevelSchema = z.enum(OSC_LEVELS);
export type OscLevel = z.infer<typeof OscLevelSchema>;

/** Playing the show: nothing that changes its content, the output's setup or the accounts. No `midi:input` below « all »: a mapped message runs any command, with every right, administration included. */
const PLAY = ["dashboards:view", ...["trigger", "level", "tempo", "blackout", "panic", "freeze", "position", "snapshot", "dmx"].map((r) => `commands:${r}`)];

const RIGHTS: Record<OscLevel, readonly string[]> = {
  none: [],
  play: PLAY,
  edit: [...PLAY, "commands:*", "show:write", "show:propose", "midi:configure"],
  all: ["*"],
};

/** An IPv4 address, or a range « address/bits ». */
const parsePeer = (text: string): { address: string; bits: number } | undefined => {
  const [address = "", bits = "32", ...rest] = text.split("/");
  const n = Number(bits);
  return !rest.length && isIPv4(address) && /^\d{1,2}$/.test(bits) && n <= 32 ? { address, bits: n } : undefined;
};

export const OscPeerSchema = z.object({ address: z.string().refine((text) => parsePeer(text) !== undefined, { error: () => say("adresse IPv4 ou plage (adresse/bits) attendue", "IPv4 address or range (address/bits) expected") }), level: OscLevelSchema });
export type OscPeer = z.infer<typeof OscPeerSchema>;

/** The sender's level: the narrowest range naming it, else the level of everybody. */
export function oscLevel(config: { level: OscLevel; peers: readonly OscPeer[] }, host: string): OscLevel {
  let best: { bits: number; level: OscLevel } | undefined;
  for (const peer of config.peers) {
    const range = parsePeer(peer.address);
    if (!range || !isIPv4(host) || (best && best.bits >= range.bits)) continue;
    const list = new BlockList();
    list.addSubnet(range.address, range.bits, "ipv4");
    if (list.check(host, "ipv4")) best = { bits: range.bits, level: peer.level };
  }
  return best?.level ?? config.level;
}

export const oscMay = (level: OscLevel) => (right: string): boolean => RIGHTS[level].some((granted) => rightMatches(granted, right));
