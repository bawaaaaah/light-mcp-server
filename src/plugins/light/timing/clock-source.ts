/**
 * Whose MIDI clock and transport the tempo follows (docs/specs/midi.md, « Horloge et position »): two inputs sending
 * clock would otherwise double the tempo, and one's Stop would stop the other. One input leads: the first sending, until
 * it falls silent. With an input named, only those matching it are heard. Pure, the time given.
 */
import type { MidiMessage } from "../midi/parse.js";

export type TransportType = Extract<MidiMessage["type"], "clock" | "start" | "stop" | "continue" | "songposition">;

export const isTransport = (type: MidiMessage["type"]): type is TransportType =>
  type === "clock" || type === "start" || type === "stop" || type === "continue" || type === "songposition";

export class ClockSource {
  private leader: { key: string; heard: number } | undefined;

  /** `silentMs`: how long without a message before another input may lead (the clock follower's own timeout). */
  constructor(
    private readonly now: () => number = () => performance.now(),
    private readonly silentMs = 500,
  ) {}

  /**
   * Whether this message is the followed input's. `client`: who relays the port (two browsers may have one port name);
   * `wanted`: the input named by the profile.
   */
  accepts(type: TransportType, port: string, client = "", wanted?: string): boolean {
    if (wanted && !port.toLowerCase().includes(wanted.toLowerCase())) return false;
    const key = `${port}\u0000${client}`;
    const t = this.now();
    if (this.leader && this.leader.key !== key && t - this.leader.heard <= this.silentMs) return false;
    // a Stop alone takes no lead: a controller's transport button must not keep the DAW's Start out
    if (type !== "stop" || this.leader?.key === key) this.leader = { key, heard: t };
    return true;
  }
}
