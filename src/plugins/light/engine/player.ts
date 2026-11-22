/**
 * Plays a technique's steps over time (docs/specs/engine-effects-timing.md):
 * - cadence in beats (follows the tempo, no phase jump when the BPM changes) or in seconds;
 * - attack = fade / step duration (0 % « claque », 100 % « respire »);
 * - order: loop, pingpong, random, weighted random (deterministic per look);
 * - optional entry fade from black on the cells the look paints (« pas 0 d'entrée »); a look that replaces another of
 *   its exclusive group comes in over it instead (ShowRuntime, crossfade).
 */
import { z } from "zod";
import { extractWhite, rng, type CellState, type Step } from "./techniques.js";
import { AUTO_WHITE, retainAutoWhite, type Color } from "../venue/frame-merge.js";
import { wheelColorIsBlack } from "../venue/color-wheel.js";
import type { ColorComponent } from "../venue/qxf-import.js";

/** A duration in beats (follows the tempo) or in seconds (fixed). */
export const EverySchema = z.union([z.object({ beats: z.number().positive() }), z.object({ seconds: z.number().positive() })]);
export type Every = z.infer<typeof EverySchema>;

/** Look entry and exit fades use the same range, including 0 seconds for a cut. */
export const FadeSecondsSchema = z.number().min(0).max(30);

export const TimingSchema = z.object({
  /** Step length: beats (musical) or seconds (fixed). */
  every: EverySchema.prefault({ beats: 1 }),
  attack: z.number().min(0).max(1).default(0),
  order: z.enum(["loop", "pingpong", "random", "weighted"]).default("loop"),
  /** Weighted order: weight per step (missing = 1). */
  weights: z.array(z.number().min(0)).optional(),
  /**
   * Entry fade (seconds): from black on the cells the look paints. A look that replaces another of its
   * exclusive group comes in over it instead, as a crossfade (docs/specs/engine-effects-timing.md).
   */
  entryFade: FadeSecondsSchema.default(0),
  /**
   * Exit fade (seconds): on stop, keep playing while scaling colours to black. When another look of its
   * exclusive group replaces it, it leaves under the incoming one over this time, or over the incoming
   * look's entry fade when it has none.
   */
  exitFade: FadeSecondsSchema.default(0),
});
export type Timing = z.infer<typeof TimingSchema>;

/** A musical clock follows either the show's beat counter or an independent fixed tempo. */
export type PlaybackTempo = { mode: "relative"; multiplier: number } | { mode: "fixed"; bpm: number };
export const SHOW_TEMPO: PlaybackTempo = { mode: "relative", multiplier: 1 };

export const sameTempo = (a: PlaybackTempo, b: PlaybackTempo): boolean =>
  a.mode === "fixed" ? b.mode === "fixed" && a.bpm === b.bpm : b.mode === "relative" && a.multiplier === b.multiplier;

export function mixColor(a: Color, b: Color, t: number): Color {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<ColorComponent>;
  const out: Color = {};
  for (const k of keys) out[k] = (a[k] ?? 0) * (1 - t) + (b[k] ?? 0) * t;
  retainAutoWhite(out, t < 1 ? a : undefined, t > 0 ? b : undefined);
  return out;
}

function mixStep(a: Step, b: Step, t: number, combine = mixColor): Step {
  return b.map((cb, k) => {
    const ca = a[k];
    if (!cb) return ca ?? null;
    if (!ca) return cb;
    return combine(ca, cb, t);
  });
}

/** Smoothstep easing for fades. */
export const ease = (t: number): number => t * t * (3 - 2 * t);

/** The order a sequence of `n` items is played in: `TimingSchema.order` (and its `weights`), drawn from `seed`. */
export interface SequenceSpec {
  order: Timing["order"];
  n: number;
  /** Weighted order: weight per item (used only when there is one per item; missing = plain random). */
  weights?: readonly number[] | undefined;
  seed: number;
}

/**
 * The item played at sequence index `i` (0, 1, 2…): loop, ping-pong, or drawn at random — deterministic for a seed,
 * never the same item twice in a row except in weighted order (where repeats are the point). The draws are memoised:
 * the function returned must be kept to replay the same sequence cheaply (a look's steps, a move's path stops, T28).
 * Pure: the same spec gives the same sequence every time.
 */
export function stepSequence({ order, n, weights: given, seed }: SequenceSpec): (i: number) => number {
  if (n <= 1) return () => 0;
  if (order === "loop") return (i) => ((Math.floor(i) % n) + n) % n;
  if (order === "pingpong") {
    const period = 2 * n - 2;
    return (i) => {
      const p = ((Math.floor(i) % period) + period) % period;
      return p < n ? p : period - p;
    };
  }
  const cache: number[] = [];
  const next = rng(seed);
  const weights = given?.length === n ? given : undefined;
  const total = weights?.reduce((a, b) => a + b, 0) ?? n;
  return (i) => {
    const at = Math.max(0, Math.floor(i));
    while (cache.length <= at) {
      const k = cache.length;
      let pick: number;
      if (weights && order === "weighted") {
        let x = next() * total;
        pick = 0;
        while (pick < n - 1 && x >= weights[pick]!) x -= weights[pick++]!;
      } else {
        pick = Math.floor(next() * n);
        // avoid repeating the same step twice in a row (except in weighted mode, where repeats are the point)
        if (k > 0 && pick === cache[k - 1]) pick = (pick + 1) % n;
      }
      cache.push(pick);
    }
    return cache[at]!;
  };
}

export class LookPlayer {
  private startBeats = 0;
  private startMs = 0;
  private beatAnchorMs = 0;
  private elapsedBeats = 0;
  private tempo: PlaybackTempo = SHOW_TEMPO;
  private entryTime = 0;
  private entrySeconds: number;
  private readonly sequence: (i: number) => number;
  private readonly rgbwSteps: Step[] | undefined;

  constructor(
    readonly steps: Step[],
    readonly timing: Timing,
    private readonly seed: number,
    private readonly entry: Step | null = null,
    autoWhite = false,
  ) {
    this.entrySeconds = timing.entryFade;
    // Extract per authored sample so that attacks also interpolate smoothly to and from an explicit W.
    if (autoWhite) this.rgbwSteps = steps.map((step) => step.map((color) => color && { ...extractWhite(color), [AUTO_WHITE]: true }));
    this.sequence = stepSequence({ order: timing.order, n: steps.length, weights: timing.weights, seed });
  }

  start(nowMs: number, beats: number): void {
    this.entryTime = nowMs;
    this.restartClock(nowMs, beats);
  }

  /** Restart only the animation. A shared look that is already visible keeps its gain. */
  restartClock(nowMs: number, beats: number): void {
    this.startMs = nowMs;
    this.beatAnchorMs = nowMs;
    this.startBeats = beats;
    this.elapsedBeats = 0;
  }

  /** A parked animation kept time off stage. Its next entry has a fresh fade and the same phase. */
  resumeClock(other: LookPlayer, nowMs: number, beats: number): void {
    this.startMs = other.startMs;
    this.elapsedBeats = other.beatsAt(nowMs, beats);
    this.beatAnchorMs = nowMs;
    this.startBeats = beats;
  }

  private beatsAt(nowMs: number, beats: number): number {
    return this.elapsedBeats + (this.tempo.mode === "fixed" ? (nowMs - this.beatAnchorMs) * this.tempo.bpm / 60_000 : (beats - this.startBeats) * this.tempo.multiplier);
  }

  /** Change speed at this instant, preserving elapsed musical beats and the fraction of the entry already seen. */
  retime(nowMs: number, beats: number, tempo: PlaybackTempo, entrySeconds: number): void {
    if (!sameTempo(this.tempo, tempo)) {
      this.elapsedBeats = this.beatsAt(nowMs, beats);
      this.beatAnchorMs = nowMs;
      this.startBeats = beats;
      this.tempo = tempo;
    }
    if (entrySeconds !== this.entrySeconds) {
      const risen = this.entrySeconds > 0 ? Math.min(1, Math.max(0, (nowMs - this.entryTime) / (1000 * this.entrySeconds))) : 1;
      this.entryTime = nowMs - risen * entrySeconds * 1000;
      this.entrySeconds = entrySeconds;
    }
  }

  /** Independent clock and gain for a speculative launch under reject/confirm rules. */
  fork(): LookPlayer {
    const copy = new LookPlayer(this.steps, this.timing, this.seed, this.entry, this.rgbwSteps !== undefined);
    copy.startMs = this.startMs;
    copy.startBeats = this.startBeats;
    copy.beatAnchorMs = this.beatAnchorMs;
    copy.elapsedBeats = this.elapsedBeats;
    copy.tempo = this.tempo;
    copy.entryTime = this.entryTime;
    copy.entrySeconds = this.entrySeconds;
    return copy;
  }

  /** Step number played at sequence index i. */
  stepAt(i: number): number {
    return this.sequence(i);
  }

  /** Progress in units of `every` since start (fractional): steps for the timing, cycles for a move. */
  position(nowMs: number, beats: number, every: Every = this.timing.every): number {
    return "beats" in every ? this.beatsAt(nowMs, beats) / every.beats : (nowMs - this.startMs) / 1000 / every.seconds;
  }

  /**
   * Step of a raw-channel sequence on the colour clock. An explicit option selects the colour's step
   * or a simple loop. A legacy table uses the colour's step when the counts match.
   */
  rawStep(nowMs: number, beats: number, count: number, syncColorSteps?: boolean): number | undefined {
    const matches = count === this.steps.length;
    if (syncColorSteps && !matches) return undefined;
    const i = Math.floor(Math.max(0, this.position(nowMs, beats)));
    return (syncColorSteps ?? matches) ? this.stepAt(i) : i % count;
  }

  /**
   * The fade the look is still rising through (its own entry fade, smoothstep, the ramp the colours
   * are mixed with): the weight its raw channels ride with, so a look's scene rises and falls
   * symmetrically, like its colours. 1 once the entry is over, and without one.
   */
  entryWeight(nowMs: number): number {
    if (!this.entry || this.entrySeconds <= 0) return 1;
    return ease(Math.min(1, Math.max(0, (nowMs - this.entryTime) / 1000 / this.entrySeconds)));
  }

  /** The fraction of a running step attack, or undefined while the current step is held. */
  private attackProgress(position: number, index: number): number | undefined {
    const attack = this.timing.attack;
    const fraction = position - index;
    if (this.steps.length <= 1 || attack === 0 || index === 0 || fraction >= attack) return undefined;
    return fraction / attack;
  }

  /** The look's colours at this time without its entry fade. */
  state(nowMs: number, beats: number, rgbw = false): Step {
    const steps = rgbw ? (this.rgbwSteps ?? this.steps) : this.steps;
    const position = Math.max(0, this.position(nowMs, beats));
    const index = Math.floor(position);
    const current = steps[this.stepAt(index)]!;
    const progress = this.attackProgress(position, index);
    return progress === undefined ? current : mixStep(steps[this.stepAt(index - 1)]!, current, ease(progress));
  }

  /** During a step attack, a lamp wheel switches between the authored hues at halfway. */
  wheelAttackState(nowMs: number, beats: number): Step | undefined {
    const position = Math.max(0, this.position(nowMs, beats));
    const index = Math.floor(position);
    const progress = this.attackProgress(position, index);
    if (progress === undefined) return undefined;
    const previous = this.steps[this.stepAt(index - 1)]!;
    const current = this.steps[this.stepAt(index)]!;
    return mixStep(previous, current, ease(progress), (from, to, weight) => {
      // A fade to or from black has only one hue. Keep its existing light threshold.
      if (wheelColorIsBlack(from) || wheelColorIsBlack(to)) return mixColor(from, to, weight);
      return progress < 0.5 ? from : to;
    });
  }

  render(nowMs: number, beats: number, rgbw = false): Step {
    const state = this.state(nowMs, beats, rgbw);
    const weight = this.entryWeight(nowMs);
    if (this.entry && weight < 1) return mixStep(this.entry, state, weight);
    return state;
  }
}

export type { CellState };
