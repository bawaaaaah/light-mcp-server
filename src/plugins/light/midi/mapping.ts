/**
 * MIDI mapping engine (docs/specs/midi.md): turns normalised MIDI messages into command
 * invocations, according to each mapping's mode, and computes the MIDI feedback to send back.
 * Pure state machine — no I/O, no clock.
 *
 * Modes (a Note On with velocity 0 is a Note Off — already normalised by parseMidi):
 *   trigger   (« Déclencher ») note on → `on` command, always; never turns off. Re-playing the same
 *             note does nothing new; release comes from the exclusive group.
 *   latch     note on toggles on/off; note off ignored.
 *   momentary (« Momentané ») active while held: note on → on (level = velocity); a new note on on
 *             the same note while held updates the level; optional aftertouch follows the level;
 *             note off → off (level 0).
 * A held momentary pad whose input goes (`forgetPort`, `forgetClient`) is released, whatever `releaseHeld` says (that
 * setting is for wheels): nothing else would ever release it.
 * CC / pitch bend drive a level directly (absolute), with optional pickup (soft takeover: the control takes over once it
 * comes near the value or crosses it; the mapping's own commands coming back are not a change made elsewhere), and
 * follow the same modes as buttons — with a threshold: a CC (or pitch bend) is « engaged » while its
 * raw value is above the mapping's threshold (0..126, 0 by default = immediate), and only then
 * answers. A trigger answers while engaged and releases once below the threshold (the exclusive group
 * for button-like actions, the level for level actions); a latch switches on the idle→engaged edge,
 * follows the level while engaged and releases on the engaged→released edge; a momentary acts while
 * engaged (a fader's travel is its level); toggle flips on every value above the threshold (some
 * controllers send only CC 127, never 0) and releases below it. A released level action rests at the
 * bottom of its scale. The same threshold applies to a note's velocity: a note on at or under it does
 * not answer.
 *
 * A pitch bend to a button action (no level) plays by edges, like a key: one action when the wheel
 * crosses its threshold upwards, one release when it comes back to it or under (a toggle flips on each
 * push). A jump (an automation stepping from 20 to 100) is one push; a value repeated above the
 * threshold (Live's chase) does nothing. The pushed state is kept by mapping and by input port (a
 * keyboard and Live on one channel stay apart): the action is released once no port pushes it any more.
 * A Start, Continue or Song Position on a port rearms its wheels without a release: the next value above
 * the threshold fires again, one at or under it releases what was held. A port gone forgets them,
 * releasing what they held when asked (the server's MIDI setting); so does a mapping removed or changed.
 * Releases made outside a message (`setMappings`, `forgetPort`) go to `onRelease`.
 */
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { matchesMidiPort } from "./input-port.js";
import type { MidiMessage } from "./parse.js";
import { positionAxisOf } from "./position-axis.js";
import { CC_ENCODINGS, DEFAULT_RELATIVE_STEP, isRelativeCc, relativeCcDelta, type CcScope } from "./relative-cc.js";

export { OS2L_PORT } from "./input-port.js";

export const CommandCallSchema = z.object({ command: z.string(), args: z.record(z.string(), z.unknown()).prefault({}) });
export type CommandCall = z.infer<typeof CommandCallSchema>;

/** A command argument read as an id: strings and numbers as text, anything else as "". */
export const argText = (value: unknown): string => (typeof value === "string" || typeof value === "number" ? String(value) : "");

export const MappingSchema = z.object({
  id: z.string(),
  label: z.string().default(""),
  input: z.object({
    /** Substring of the source/port name; absent = any watched input. */
    port: z.string().optional(),
    exactPort: z.boolean().optional(),
    encoding: z.enum(CC_ENCODINGS).optional(),
    type: z.enum(["note", "cc", "programchange", "pitchbend"]),
    channel: z.number().int().min(1).max(16),
    number: z.number().int().min(0).max(127).default(0),
  }),
  mode: z.enum(["trigger", "latch", "momentary", "toggle"]).default("trigger"),
  /** Raw value the input must exceed to answer (CC, pitch bend's top 7 bits, note velocity); 0 = immediate; 127 would never answer. */
  threshold: z.number().min(0).max(126).default(0),
  /** Button: `on` (and `off`) commands. Fader: `on` with the level injected as `levelArg`. */
  on: CommandCallSchema,
  off: CommandCallSchema.optional(),
  /** For level-driven actions: name of the argument receiving the scaled level (0..1). */
  levelArg: z.string().optional(),
  scale: z
    .object({
      inMin: z.number().int().min(0).max(16383).default(0),
      inMax: z.number().int().min(0).max(16383).default(127),
      outMin: z.number().min(0).max(1).default(0),
      outMax: z.number().min(0).max(1).default(1),
      curve: z.enum(["linear", "log", "exp"]).default("linear"),
      step: z.number().positive().max(1).optional(),
    })
    .prefault({}),
  followAftertouch: z.boolean().default(false),
  pickup: z.boolean().default(false),
  /**
   * A CC button (« toggle » or « trigger », no level) : a value equal to the previous one this mapping received from the
   * same controller (its input, and its client for Web MIDI), within `REPEAT_MS` of it, is ignored (a controller or Live
   * sending one press twice; decisions of 2026-11-18). Off by default: a pad sending CC 127 at each press toggles at each
   * press. A real new press, after a pause or another value, or from another controller, goes.
   */
  ignoreRepeats: z.boolean().optional(),
  feedback: z.enum(["none", "note", "cc", "position-cc"]).default("note"),
  danger: z.boolean().default(false),
  notes: z.string().optional(),
}).refine((mapping) => !isRelativeCc(mapping.input.encoding) || positionAxisOf(mapping) !== undefined, {
  path: ["input", "encoding"],
  message: "Relative CC requires a single pan or tilt axis and position.nudge",
}).refine((mapping) => mapping.feedback !== "position-cc" || positionAxisOf(mapping) !== undefined, {
  path: ["feedback"],
  message: "Position feedback requires a pan or tilt CC for one fixture",
});
export type Mapping = z.infer<typeof MappingSchema>;

/** CC feedback shares the active profile's output regardless of the mapping's input port. */
export function ccFeedbackKey(mapping: Mapping): number | undefined {
  if (mapping.feedback === "cc" || mapping.feedback === "position-cc") return (mapping.input.channel - 1) * 128 + mapping.input.number;
  return undefined;
}

/** Two mappings with the same key answer the same MIDI message. */
export function mappingInputKey(m: { input: { type: string; channel: number; number?: number; port?: string } }): string {
  return `${m.input.type}:${m.input.channel}:${m.input.number ?? 0}:${m.input.port ?? ""}`;
}

export interface MappingOutput {
  calls: CommandCall[];
  /** The mappings the message matched, with or without a call (a note off in latch matches and does nothing). */
  matched: { id: string; label: string; mode: Mapping["mode"] }[];
  /** Feedback MIDI messages (raw bytes) to send on the feedback port. */
  feedback: number[][];
}

function scaleValue(raw: number, s: Mapping["scale"]): number {
  const t = Math.min(1, Math.max(0, (raw - s.inMin) / Math.max(1, s.inMax - s.inMin)));
  const shaped = s.curve === "log" ? Math.log1p(9 * t) / Math.log(10) : s.curve === "exp" ? (Math.pow(10, t) - 1) / 9 : t;
  return s.outMin + shaped * (s.outMax - s.outMin);
}

function withLevel(call: CommandCall, levelArg: string | undefined, level: number): CommandCall {
  return levelArg ? { command: call.command, args: { ...call.args, [levelArg]: Math.round(level * 1000) / 1000 } } : call;
}

/** A released control rests at the bottom of its scale (outMin), not at a hard 0: an inverted fader rests at its top. */
function restLevel(m: Mapping): number {
  return scaleValue(0, m.scale);
}

/** Releasing a mapping sends its `off`, or a level action back at rest; nothing for a bare button (re-sending `on` would fire it twice). */
function release(m: Mapping, out: MappingOutput): void {
  const rest = restLevel(m);
  const call = m.off ? withLevel(m.off, m.levelArg, rest) : m.levelArg ? withLevel(m.on, m.levelArg, rest) : undefined;
  if (call) out.calls.push(call);
}

/** Within this, two levels are the same one: a command carries its level rounded to 3 decimals. */
const SAME_LEVEL = 0.001;
/** A level sent is expected back within this: its command runs after the mapper answered. */
const ECHO_MS = 250;
/** pickup: how near the control must come to the value to take it over. */
const PICKUP_NEAR = 0.03;

/**
 * How close an equal value must follow the previous one to be a repetition (`ignoreRepeats`): a double send of one press
 * (a controller's, Live's chase or a resend) comes within a few ms; no hand presses one pad twice in 150 ms (over six
 * presses a second), so a real new press always goes.
 */
export const REPEAT_MS = 150;

interface MappingState {
  /** For `ignoreRepeats`: per controller (input and client), the last raw value this mapping received from it, and when. */
  received?: Map<string, { raw: number; at: number }>;
  active: boolean;
  held: boolean;
  level: number;
  /** pickup: true once the physical control met the current value */
  caught: boolean;
  /** pickup: where the physical control was at its last message. */
  physical?: { key: string; level: number };
  /** pickup: levels sent and maybe not back yet (with the one before them), so they are not taken for outside changes. */
  sent?: { level: number; at: number }[];
}

/** A pitch bend to a button action: played by edges (see the header). */
const isWheelButton = (m: Mapping): boolean => m.input.type === "pitchbend" && !m.levelArg;

/** A wheel's hold on one input: pushed above its threshold, or rearmed by a transport restart while pushed. */
type Hold = "pushed" | "rearmed";

/** Between an input's port and the client relaying it (a browser's connection) in a hold's key; neither carries it. */
const KEY_SEP = "\u0000";
const holdKey = (port: string | undefined, client: string | undefined): string => `${port ?? ""}${KEY_SEP}${client ?? ""}`;
const portOfKey = (key: string): string => key.slice(0, key.indexOf(KEY_SEP));

/** Why a release came with no message: an input gone, gone with a profile change (the host tells it apart), a mapping changed or removed. */
export type ReleaseCause = "input" | "profile" | "mapping";

export class MidiMapper {
  /**
   * `now`: the clock, in ms (injected: the repetitions of `ignoreRepeats` are told apart by time); monotonic by default
   * (`performance.now()`), so a wall clock set back never makes a new press look like a repetition.
   */
  constructor(private readonly now: () => number = () => performance.now()) {}

  private mappings: Mapping[] = [];
  private readonly state = new Map<string, MappingState>();
  /**
   * The wheels to a button holding their action, by mapping id, then by input: its port and the client relaying it (a
   * browser's connection, for Web MIDI: two browsers with a « Pad » stay two inputs).
   */
  private readonly holds = new Map<string, Map<string, Hold>>();
  /** The mappings whose action a wheel fired and still holds: set at its push, cleared once released, here or elsewhere. */
  private readonly wheelHeld = new Set<string>();
  /** The momentary pads held, by mapping id: the inputs (keyed as in `holds`) holding each. */
  private readonly pads = new Map<string, Set<string>>();
  /** Each release made outside a message, by mapping, with the input it came from: the host runs its calls and feedback. */
  onRelease: (out: MappingOutput, cause: ReleaseCause, port: string) => void = () => undefined;

  setMappings(mappings: Mapping[]): void {
    const before = new Map(this.mappings.map((m) => [m.id, m]));
    this.mappings = mappings.map((m) => MappingSchema.parse(m));
    // a wheel's hold no longer valid (its mapping removed, its input, kind or action changed): released, forgotten
    for (const [id, holds] of [...this.holds]) {
      const old = before.get(id);
      const now = this.mappings.find((m) => m.id === id);
      const same =
        old &&
        now &&
        isWheelButton(now) &&
        now.input.channel === old.input.channel &&
        (now.input.port ?? "") === (old.input.port ?? "") &&
        now.input.exactPort === old.input.exactPort &&
        now.levelArg === old.levelArg &&
        isDeepStrictEqual([now.on, now.off], [old.on, old.off]); // another action: the old one released
      if (same) continue;
      this.holds.delete(id);
      if (old) this.releaseHeld(old, "mapping", portOfKey([...holds.keys()][0] ?? KEY_SEP));
    }
    for (const id of [...this.state.keys()]) if (!this.mappings.some((m) => m.id === id)) this.state.delete(id);
    for (const id of [...this.wheelHeld]) if (!this.mappings.some((m) => m.id === id)) this.wheelHeld.delete(id);
    for (const id of [...this.pads.keys()]) if (!this.mappings.some((m) => m.id === id)) this.pads.delete(id);
  }

  /** A transport restart on a port (Start, Continue, Song Position): its wheels rearmed, whoever relays it; nothing released yet. */
  rearm(port?: string): void {
    for (const holds of this.holds.values()) for (const [key, hold] of holds) if (hold === "pushed" && portOfKey(key) === (port ?? "")) holds.set(key, "rearmed");
  }

  /**
   * An input gone: its wheels and pads forgotten, a held momentary pad released. A port with a client is that client's input only (a browser's); without one, the
   * port whoever relays it. With `releaseHeld`, an action no other input holds any more is released (a toggle keeps its
   * state: no input holds it).
   */
  forgetPort(port: string, releaseHeld: boolean, client?: string): void {
    this.forget((key) => (client === undefined ? portOfKey(key) === port : key === holdKey(port, client)), releaseHeld);
  }

  /** A client gone (a browser's connection closed): every input it relayed forgotten, as `forgetPort` does. */
  forgetClient(client: string, releaseHeld: boolean): void {
    this.forget((key) => key.endsWith(`${KEY_SEP}${client}`), releaseHeld);
  }

  private forget(gone: (key: string) => boolean, releaseHeld: boolean): void {
    for (const s of this.state.values()) if (s.physical && gone(s.physical.key)) delete s.physical;
    for (const { received } of this.state.values()) for (const key of received?.keys() ?? []) if (gone(key)) received!.delete(key);
    for (const [id, pads] of [...this.pads]) {
      const keys = [...pads].filter(gone);
      if (!keys.length) continue;
      for (const key of keys) pads.delete(key);
      if (pads.size) continue;
      this.pads.delete(id);
      const m = this.mappings.find((x) => x.id === id);
      const s = this.state.get(id);
      if (!m || m.mode !== "momentary" || !s?.held) continue;
      s.held = false;
      s.active = false;
      s.level = restLevel(m);
      const out: MappingOutput = { calls: [], feedback: [], matched: [{ id: m.id, label: m.label, mode: m.mode }] };
      release(m, out);
      out.feedback.push(...this.feedbackFor(m, s));
      this.onRelease(out, "input", portOfKey(keys[0]!));
    }
    for (const [id, holds] of [...this.holds]) {
      const keys = [...holds.keys()].filter(gone);
      if (!keys.length) continue;
      for (const key of keys) holds.delete(key);
      if (holds.size) continue;
      this.holds.delete(id);
      const m = this.mappings.find((x) => x.id === id);
      if (m && releaseHeld) this.releaseHeld(m, "input", portOfKey(keys[0]!));
    }
  }

  /**
   * Releases a wheel's held action, with its feedback, to `onRelease`: only one the wheel still holds (not a toggle's, whose
   * state is no hold; not one released elsewhere, then started again by hand).
   */
  private releaseHeld(m: Mapping, cause: ReleaseCause, port: string): void {
    const s = this.state.get(m.id);
    if (!this.wheelHeld.delete(m.id) || !s?.active || m.mode === "toggle") return;
    const out: MappingOutput = { calls: [], feedback: [], matched: [{ id: m.id, label: m.label, mode: m.mode }] };
    s.active = false;
    s.level = restLevel(m);
    release(m, out);
    out.feedback.push(...this.feedbackFor(m, s));
    this.onRelease(out, cause, port);
  }

  list(): Mapping[] {
    return this.mappings;
  }

  /**
   * Whether `raw` repeats the previous value this controller (`from`) sent within `REPEAT_MS` (the time of each value kept,
   * a repetition's too). A clock that went back (it should not: monotonic) counts as a pause: the value goes.
   */
  private repeated(s: MappingState, raw: number, from: string): boolean {
    const now = this.now();
    const received = (s.received ??= new Map<string, { raw: number; at: number }>());
    const before = received.get(from);
    const repeat = before !== undefined && before.raw === raw && now >= before.at && now - before.at < REPEAT_MS;
    received.set(from, { raw, at: now });
    return repeat;
  }

  private holdPad(id: string, key: string): void {
    let keys = this.pads.get(id);
    if (!keys) this.pads.set(id, (keys = new Set()));
    keys.add(key);
  }

  private st(id: string): MappingState {
    let s = this.state.get(id);
    if (!s) this.state.set(id, (s = { active: false, held: false, level: 0, caught: true }));
    return s;
  }

  private matches(m: Mapping, msg: MidiMessage, port?: string): boolean {
    if (!matchesMidiPort(m.input, port)) return false;
    switch (m.input.type) {
      case "note":
        return (
          (msg.type === "noteon" || msg.type === "noteoff" || msg.type === "polyaftertouch") && msg.channel === m.input.channel && msg.note === m.input.number
        ) || (msg.type === "channelaftertouch" && msg.channel === m.input.channel && m.followAftertouch);
      case "cc":
        return msg.type === "cc" && msg.channel === m.input.channel && msg.controller === m.input.number;
      case "programchange":
        return msg.type === "programchange" && msg.channel === m.input.channel && msg.program === m.input.number;
      case "pitchbend":
        return msg.type === "pitchbend" && msg.channel === m.input.channel;
    }
  }

  private feedbackFor(m: Mapping, s: MappingState): number[][] {
    if (m.feedback === "none" || m.feedback === "position-cc") return [];
    const value = Math.round((s.active ? (m.levelArg ? s.level : 1) : 0) * 127);
    const ch = m.input.channel - 1;
    if (m.feedback === "cc") return [[0xb0 | ch, m.input.number, value]];
    return value > 0 ? [[0x90 | ch, m.input.number, value]] : [[0x80 | ch, m.input.number, 0]];
  }

  /** `client`: who relays the input (a browser's connection, for Web MIDI), so two relaying one port name stay apart. */
  handle(msg: MidiMessage, port?: string, client?: string, ccScope?: CcScope): MappingOutput {
    const out: MappingOutput = { calls: [], feedback: [], matched: [] };
    // the transport restarted on this port (Live's play, a locate): the value it sends next is a new push
    if (msg.type === "start" || msg.type === "continue" || msg.type === "songposition") {
      this.rearm(port);
      return out;
    }
    for (const m of this.mappings) {
      const encoding = m.input.encoding;
      const relative = isRelativeCc(encoding);
      if (ccScope && relative !== (ccScope === "relative")) continue;
      if (!this.matches(m, msg, port)) continue;
      out.matched.push({ id: m.id, label: m.label, mode: m.mode });
      if (msg.type === "cc" && relative && m.levelArg) {
        const steps = relativeCcDelta(encoding, msg.value);
        if (steps) out.calls.push({ command: m.on.command, args: { ...m.on.args, [m.levelArg]: steps * (m.scale.step ?? DEFAULT_RELATIVE_STEP) } });
        continue;
      }
      const s = this.st(m.id);
      const before = { active: s.active, level: s.level };
      const callsBefore = out.calls.length;
      // a note in « toggle » is a latch: each note on above the threshold flips it
      const mode = m.mode === "toggle" ? "latch" : m.mode;

      if (m.input.type === "pitchbend" && !m.levelArg && msg.type === "pitchbend") {
        // a wheel to a button: by edges, by port (a jump is one push, a repeated value nothing new)
        const key = holdKey(port, client);
        let holds = this.holds.get(m.id);
        const hold = holds?.get(key);
        const engaged = msg.value >> 7 > m.threshold;
        if (engaged) {
          if (hold === "pushed") continue;
          if (!holds) this.holds.set(m.id, (holds = new Map<string, Hold>()));
          // another port pushing it already holds the action; else this push fires it (after a rearm, or a port kept)
          const othersHold = [...holds.keys()].some((p) => p !== key);
          holds.set(key, "pushed");
          if (m.mode === "toggle") {
            s.active = !s.active;
            s.level = s.active ? 1 : restLevel(m);
            if (s.active) out.calls.push(m.on);
            else release(m, out);
          } else if (!othersHold) {
            // a new push; after a transport restart, the action again (Live's value fires once more)
            s.active = true;
            s.level = 1;
            out.calls.push(m.on);
            this.wheelHeld.add(m.id);
          }
        } else {
          if (!hold) continue;
          holds!.delete(key);
          if (holds!.size === 0) this.holds.delete(m.id);
          // back at rest, and no other port pushing it: released, except a toggle (its next push switches it)
          // only what the wheel still holds: an action released elsewhere then started by hand is not the wheel's
          if (holds!.size === 0 && m.mode !== "toggle" && s.active && this.wheelHeld.delete(m.id)) {
            s.active = false;
            s.level = restLevel(m);
            release(m, out);
          }
        }
      } else if (msg.type === "cc" && m.ignoreRepeats && !m.levelArg && (m.mode === "toggle" || m.mode === "trigger") && this.repeated(s, msg.value, holdKey(port, client))) {
        continue; // the same value again, too soon after: one press sent twice, not a new one
      } else if (m.input.type === "cc" || m.input.type === "pitchbend") {
        const raw = msg.type === "cc" ? msg.value : msg.type === "pitchbend" ? msg.value >> 7 : 0;
        const level = scaleValue(raw, m.scale);
        // only the same input crosses: another controller, or this one plugged back, is somewhere else
        const from = holdKey(port, client);
        const last = s.physical?.key === from ? s.physical.level : undefined;
        s.physical = { key: from, level };
        if (m.pickup && !s.caught) {
          // near the value, or past it since the last message (a fast travel sends nothing near)
          if (Math.abs(level - s.level) > PICKUP_NEAR && !(last !== undefined && (last - s.level) * (level - s.level) < 0)) continue;
          s.caught = true;
        }
        const engaged = raw > m.threshold; // the raw value is the control's own domain (CC: 0..127)
        const rest = restLevel(m);
        switch (m.mode) {
          case "latch": {
            // the CC is a switch: above the threshold it is latched on, below it latched off
            if (engaged && !s.active) {
              s.active = true;
              s.level = level;
              out.calls.push(withLevel(m.on, m.levelArg, level));
            } else if (!engaged && s.active) {
              s.active = false;
              s.level = rest;
              release(m, out);
            } else if (engaged) {
              s.level = level; // latched: the level follows the control, and so does a level action
              if (m.levelArg) out.calls.push(withLevel(m.on, m.levelArg, level));
            }
            break;
          }
          case "momentary": {
            // engaged while held (above the threshold): a fader's travel is its level
            if (engaged) {
              this.holdPad(m.id, holdKey(port, client));
              const first = !s.held;
              s.held = true;
              s.active = true;
              s.level = level;
              if (first || m.levelArg) out.calls.push(withLevel(m.on, m.levelArg, level));
            } else if (s.held) {
              this.pads.delete(m.id);
              s.held = false;
              s.active = false;
              s.level = rest;
              release(m, out);
            }
            break;
          }
          case "trigger": {
            // An absolute position axis owns its full range: its first CC may already be at the lower stop.
            const positionAtZero = raw === 0 && positionAxisOf(m) !== undefined;
            // trigger « Déclencher »: above the threshold the CC answers with its level, straight away,
            // and never latches; crossing below it releases the action once (exclusive group for
            // button-like actions, the level itself for level actions: a released fader rests)
            if (engaged || positionAtZero) {
              s.active = true;
              s.level = level;
              out.calls.push(withLevel(m.on, m.levelArg, level));
            } else if (s.active) {
              s.active = false;
              s.level = rest;
              release(m, out);
            }
            break;
          }
          case "toggle": {
            // « Toggle »: every value above the threshold toggles the switch — on, then off, then on.
            // A value below the threshold does nothing: returning to 0 must not release nor toggle it,
            // so a CC button (127 then 0) toggles on its next activation above the threshold instead of
            // being released by its own fall.
            if (engaged) {
              s.active = !s.active;
              s.level = s.active ? level : rest;
              if (s.active) out.calls.push(withLevel(m.on, m.levelArg, level));
              else release(m, out);
            }
            break;
          }
        }
      } else if (m.input.type === "programchange") {
        // a program change carries only a high value: in « trigger » mode it always fires (unchanged),
        // in every other mode it toggles the action on (first receipt) and off (second receipt)
        if (m.mode === "trigger") {
          s.active = true;
          s.level = 1;
          out.calls.push(m.on);
        } else {
          s.active = !s.active;
          s.level = s.active ? 1 : restLevel(m);
          if (s.active) out.calls.push(m.on);
          else release(m, out);
        }
      } else if (msg.type === "noteon") {
        // a note on at or under the threshold (a light hit) does not answer
        if (msg.velocity > m.threshold) {
          const level = scaleValue(msg.velocity, m.scale);
          if (mode === "trigger") {
            s.active = true;
            s.level = level;
            out.calls.push(withLevel(m.on, m.levelArg, level));
          } else if (mode === "latch") {
            s.active = !s.active;
            s.level = s.active ? level : restLevel(m);
            if (s.active) out.calls.push(withLevel(m.on, m.levelArg, level));
            else release(m, out);
          } else {
            // momentary: first press turns on; a re-press while held updates the level only
            this.holdPad(m.id, holdKey(port, client));
            s.level = level;
            if (!s.held || m.levelArg) out.calls.push(withLevel(m.on, m.levelArg, level));
            s.held = true;
            s.active = true;
          }
        }
      } else if (msg.type === "noteoff") {
        if (m.mode === "momentary" && s.held) {
          this.pads.delete(m.id);
          s.held = false;
          s.active = false;
          s.level = restLevel(m);
          release(m, out);
        }
      } else if ((msg.type === "polyaftertouch" || msg.type === "channelaftertouch") && m.mode === "momentary" && m.followAftertouch && s.held) {
        const level = scaleValue(msg.pressure, m.scale);
        s.level = level;
        out.calls.push(withLevel(m.on, m.levelArg, level));
      }

      if (m.pickup && m.levelArg) this.expectBack(s, out.calls.slice(callsBefore), m.levelArg, before.level);
      if (before.active !== s.active || before.level !== s.level) out.feedback.push(...this.feedbackFor(m, s));
    }
    return out;
  }

  /** pickup: keeps the levels just sent, to know them when they come back (`syncState`). */
  private expectBack(s: MappingState, calls: CommandCall[], levelArg: string, previous: number): void {
    for (const call of calls) {
      const level = call.args[levelArg];
      if (typeof level !== "number") continue;
      const at = this.now();
      const sent = (s.sent ?? []).filter((e) => at - e.at < ECHO_MS);
      if (!sent.length) sent.push({ level: previous, at });
      sent.push({ level, at });
      s.sent = sent;
    }
  }

  /**
   * Re-syncs a mapping's state from the outside (UI, OSC, MCP, timeline changed the target) and
   * returns the feedback to send: feedback reflects every change, whatever its origin.
   */
  syncState(mappingId: string, active: boolean, level?: number): number[][] {
    const m = this.mappings.find((x) => x.id === mappingId);
    if (!m) return [];
    const s = this.st(mappingId);
    if (!active) this.wheelHeld.delete(mappingId); // released elsewhere: no longer the wheel's to release
    const nextLevel = level ?? (active ? 1 : 0);
    const same = Math.abs(s.level - nextLevel) <= SAME_LEVEL;
    if (same) s.sent = undefined; // the last value sent is there: every command before it has run
    else if (s.sent?.some((e) => this.now() - e.at < ECHO_MS && Math.abs(e.level - nextLevel) <= SAME_LEVEL)) return []; // an earlier one of ours
    if (s.active === active && same) return [];
    s.active = active;
    if (!same) {
      s.level = nextLevel;
      s.sent = undefined;
      if (m.pickup) s.caught = false;
    }
    return this.feedbackFor(m, s);
  }

  /** Feedback of every mapping's current state (resync controllers another program has written to). */
  allFeedback(): number[][] {
    return this.mappings.flatMap((m) => this.feedbackFor(m, this.st(m.id)));
  }
}
