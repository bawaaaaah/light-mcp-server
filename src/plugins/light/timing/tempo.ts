/**
 * Tempo source for the whole engine: manual BPM, tap tempo, MIDI clock (with SPP position), or the
 * tempo a microphone in the interface hears (its beats too, caught up smoothly).
 * Raises `clockMissing` when MIDI clock is the selected source but no clock arrives — the real
 * trap where nothing follows the tempo and nothing says so (docs/specs/midi.md).
 *
 * Two clocks, never mixed up:
 * - `beats` drives the looks' cadence: monotonic, it follows the clock ticks as they arrive,
 *   free-runs at the last known tempo after a Stop or when the clock is missing (looks never freeze
 *   between songs), and ignores position jumps (a scrub must not hold a look on its first step);
 * - `position` is the song position (SPP + ticks) while the DAW plays, for following sections.
 */
import type { MidiMessage } from "../midi/parse.js";
import { MidiClockFollower, TEMPO_BOUNDS } from "./midi-clock.js";

export type TempoSource = "manual" | "tap" | "midi" | "audio" | "os2l" | "link";

export interface TempoState {
  bpm: number;
  source: TempoSource;
  /** MIDI clock: ticks arriving; manual/tap: always true. */
  receiving: boolean;
  running: boolean;
  /** Engine beats (quarter notes) for the looks' cadence: monotonic, never frozen. */
  beats: number;
  /** Song position in beats from the MIDI clock (SPP), only while the DAW plays. */
  position: number | null;
  clockMissing: boolean;
  /** MIDI clock ticks arrive, whatever the source: Ableton plays, followed or not. */
  clock: boolean;
}

const TAP_WINDOW = 4;
const TAP_RESET_MS = 2000;
/** A heard beat's phase is caught up over this many beats, never by a jump. */
const CATCH_UP_BEATS = 2;

/** The tempo that can be set or followed, and the one a tap keeps to unless the machine lifts its bounds. */
export { TEMPO_BOUNDS };
/**
 * What a tap with its bounds lifted still keeps to, and so the widest tempo there is. Above: a step of one beat lasts
 * 60 ms, more than two output frames at 44 Hz, and the MIDI clock out (24 a beat, 0.4 a millisecond) stays far from its
 * stall rule and from what a DIN cable carries; two taps under 60 ms apart are a bounce. Below: the arrival frame of
 * `strictBounds` (ten minutes ahead) still lies past a glide of 64 beats.
 */
export const UNBOUNDED_TAP_BOUNDS = { min: 10, max: 1000 } as const;
const inRange = (bpm: number, bounds: { min: number; max: number } = TEMPO_BOUNDS): boolean => bpm >= bounds.min && bpm <= bounds.max;

export class TempoClock {
  private source: TempoSource = "manual";
  private manualBpm = 120;
  private taps: number[] = [];
  private readonly follower = new MidiClockFollower();
  /** free-running phase anchor for manual/tap, and the last followed point for MIDI */
  private anchor = { atMs: 0, beats: 0 };
  /** MIDI: ticks counted at the last followed point (undefined while free-running). */
  private lastPlayed: number | undefined;
  private lastMidiBpm: number | undefined;
  /** The input whose clock is followed, while it keeps ticking. */
  private clockFrom: string | undefined;
  /** audio: a slightly faster or slower pace until `untilMs`, catching up the music's beats. */
  private nudge: { untilMs: number; bpm: number } | undefined;

  /** `tapUnbounded`: the machine's setting, read at each tap. */
  constructor(
    private readonly now: () => number = () => performance.now(),
    private readonly tapUnbounded: () => boolean = () => false,
  ) {
    this.anchor.atMs = now();
  }

  setSource(source: TempoSource): void {
    this.reanchor();
    this.lastPlayed = undefined;
    this.source = source;
  }

  setBpm(bpm: number): void {
    if (!inRange(bpm)) throw new RangeError(`BPM ${bpm} hors de 20..400`);
    this.reanchor();
    this.manualBpm = bpm;
    if (this.source === "midi") this.source = "manual";
  }

  /**
   * The tempo of the last taps; null while it cannot be told: one tap only, or a tap putting it past the tap's bounds
   * (20..400 BPM, a bounce; 10..1000 with them lifted), the tempo then left as it is.
   */
  tap(): number | null {
    const t = this.now();
    const unbounded = this.tapUnbounded();
    if (this.taps.length && t - this.taps[this.taps.length - 1]! > this.tapResetMs(unbounded)) this.taps = [];
    const taps = [...this.taps, t].slice(-(TAP_WINDOW + 1));
    const bpm = taps.length < 2 ? undefined : (60000 * (taps.length - 1)) / (t - taps[0]!);
    if (bpm !== undefined && !inRange(bpm, unbounded ? UNBOUNDED_TAP_BOUNDS : TEMPO_BOUNDS)) return null; // not counted: the next tap is timed from those before
    this.taps = taps;
    if (bpm === undefined) return null;
    this.reanchor();
    this.manualBpm = Math.round(bpm * 10) / 10;
    this.source = "tap";
    this.anchor = { atMs: t, beats: Math.ceil(this.anchor.beats) }; // a tap lands on a beat
    return this.manualBpm;
  }

  /**
   * The pause after which a tap starts a new series. With the bounds lifted, a slow tempo needs longer than two
   * seconds: the slowest beat after a first tap, then twice the series' own spacing.
   */
  private tapResetMs(unbounded: boolean): number {
    if (!unbounded) return TAP_RESET_MS;
    if (this.taps.length < 2) return 60000 / UNBOUNDED_TAP_BOUNDS.min;
    return Math.max(TAP_RESET_MS, (2 * (this.taps[this.taps.length - 1]! - this.taps[0]!)) / (this.taps.length - 1));
  }

  /**
   * The tempo of the music from outside: heard in the room (a microphone in the interface, « audio »)
   * or told by DJ software (OS2L, on each beat): its BPM, and how long ago one of its beats fell. The
   * count then runs slightly faster or slower for two beats, until its beats fall on the music's:
   * never a jump (a step would flash twice or be skipped), never backward.
   */
  follow(bpm: number, beatAgoMs?: number, source: "audio" | "os2l" | "link" = "audio"): void {
    if (!inRange(bpm)) throw new RangeError(`BPM ${bpm} hors de 20..400`);
    this.reanchor();
    this.manualBpm = Math.round(bpm * 10) / 10;
    this.source = source;
    if (beatAgoMs === undefined || beatAgoMs < 0) return;
    // where the count was when the music's beat fell, and how far that is from a whole beat
    const then = this.anchor.beats - (beatAgoMs / 60000) * this.manualBpm;
    const error = Math.round(then) - then;
    if (Math.abs(error) < 0.01) return;
    const span = (CATCH_UP_BEATS * 60000) / this.manualBpm;
    this.nudge = { untilMs: this.anchor.atMs + span, bpm: this.manualBpm * (1 + error / CATCH_UP_BEATS) };
  }

  /** MIDI clock ticks arrive (whatever the selected source). */
  midiReceiving(): boolean {
    return this.follower.state(this.now()).receiving;
  }

  /**
   * One clock at a time: a DAW syncing two watched inputs would count every beat twice. While it ticks, another
   * input can neither stop it nor move a running song; a Start or a Continue takes the lead over, so that a
   * device only ticking never keeps the DAW out.
   */
  handleMidi(msg: MidiMessage, input = ""): void {
    const t = this.now();
    const takes = msg.type === "start" || msg.type === "continue";
    if (!takes && this.clockFrom !== undefined && this.clockFrom !== input) {
      const led = this.follower.state(t);
      // a position while nothing runs disturbs nothing, and comes before the Continue that takes over
      if (led.receiving && !(msg.type === "songposition" && !led.running)) return;
    }
    if (takes || msg.type === "clock") this.clockFrom = input;
    this.follower.handle(msg, t);
  }

  private reanchor(): void {
    const s = this.state();
    this.anchor = { atMs: this.now(), beats: s.beats };
    this.nudge = undefined;
  }

  state(): TempoState {
    return this.read(true);
  }

  /** The same reading as `state`, moving nothing: the MIDI follow point stays where the engine left it (a preview reads it, look.frames). */
  peek(): TempoState {
    return this.read(false);
  }

  /** `commit`: the engine's frame, which moves the MIDI follow point (the anchor, the ticks played) to now. */
  private read(commit: boolean): TempoState {
    const t = this.now();
    if (this.source === "midi") {
      const s = this.follower.state(t);
      if (s.bpm && commit) this.lastMidiBpm = s.bpm;
      const bpm = s.bpm ?? this.lastMidiBpm ?? this.manualBpm;
      const freeRun = this.anchor.beats + ((t - this.anchor.atMs) / 60000) * bpm;
      let followed: number;
      if (s.following) {
        // Follow the ticks (SPP jumps do not move them); a start continues from the free-run.
        followed = this.lastPlayed === undefined ? freeRun : this.anchor.beats + (s.played - this.lastPlayed);
        if (commit) {
          this.lastPlayed = s.played;
          this.anchor = { atMs: t, beats: followed };
        }
      } else {
        followed = freeRun;
        // stopped or missing: free-run frame by frame. From an old point, each change of the measured tempo
        // would be applied to all the time since, and the count would leap forward and back.
        if (commit) {
          this.lastPlayed = undefined;
          this.anchor = { atMs: t, beats: followed };
        }
      }
      return { bpm, source: "midi", receiving: s.receiving, running: s.running, beats: followed, position: s.running ? s.beats : null, clockMissing: !s.receiving, clock: s.receiving };
    }
    let beats = this.anchor.beats + ((t - this.anchor.atMs) / 60000) * this.manualBpm;
    if (this.nudge) {
      const caught = Math.min(t, this.nudge.untilMs) - this.anchor.atMs;
      beats += (caught / 60000) * (this.nudge.bpm - this.manualBpm);
    }
    return { bpm: this.manualBpm, source: this.source, receiving: true, running: true, beats, position: null, clockMissing: false, clock: this.follower.state(t).receiving };
  }
}
