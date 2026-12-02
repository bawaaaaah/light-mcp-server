/**
 * The look editor's visualizer (docs/specs/ui-dashboards.md, « Visualiser »), the part with no React: its clock (time
 * injectable), the windows of frames it asks of the server (`look.frames`, computed by the show's own frame code) and
 * the frame shown between two of them. Nothing here works a light out: the server's frames are only played in time.
 */
import type { FixtureFrame, LookFrame } from "../../src/plugins/light/show/look-frames.js";
import type { LiveBeam } from "../../src/plugins/light/venue/venue.js";
import { MAX_FLASHES_PER_SECOND } from "../../src/plugins/light/show/flashes.js";

/** Seconds between two frames asked, seconds a window lasts, and how early (seconds) the next one is asked. */
export const VISU_STEP = 0.1;
export const VISU_SPAN = 4;
export const VISU_LEAD = 1.5;
/** The finer step for a fast chase (a step shorter than two frames), and its window: 41 frames still. */
export const VISU_FINE_STEP = 0.05;
export const VISU_FINE_SPAN = 2;

/** A play / pause clock in seconds, on an injectable time source in milliseconds (performance.now by default). */
export class PlayClock {
  private origin: number;
  private held = 0;
  private running = true;

  constructor(private readonly now: () => number = () => performance.now()) {
    this.origin = now();
  }

  get playing(): boolean {
    return this.running;
  }

  /** Seconds played since the start. */
  time(): number {
    return this.running ? this.held + (this.now() - this.origin) / 1000 : this.held;
  }

  play(): void {
    if (this.running) return;
    this.origin = this.now();
    this.running = true;
  }

  pause(): void {
    if (!this.running) return;
    this.held = this.time();
    this.running = false;
  }

  /** Back to `seconds` (0: the launch), playing or not as before. */
  seek(seconds: number): void {
    this.held = Math.max(0, seconds);
    this.origin = this.now();
  }
}

export interface FramesWindow {
  from: number;
  span: number;
  step: number;
}

const ms = (s: number) => Math.round(s * 1000) / 1000;

/** The window that holds `t`, starting on the step at or before it. */
export function windowAt(t: number, step = VISU_STEP, span = VISU_SPAN): FramesWindow {
  return { from: ms(Math.max(0, Math.floor(t / step + 1e-9) * step)), span, step };
}

/**
 * What to ask while playing at `t`, if anything: nothing while `blocked` (a refusal waits its delay); the window holding
 * `t`, replacing the frames, when none is held at or after `t` (a first window refused, frames all dropped as too old,
 * a long pause); else the window after the last frame held, once `t` comes within `lead` of it.
 */
export function planAsk(frames: readonly LookFrame[], t: number, blocked: boolean, step = VISU_STEP, span = VISU_SPAN, lead = VISU_LEAD): { window: FramesWindow; replace: boolean } | undefined {
  if (blocked) return undefined;
  const last = frames.at(-1);
  if (!last || last.t < t) return { window: windowAt(t, step, span), replace: true };
  if (t < last.t - lead) return undefined;
  return { window: { from: ms(last.t + step), span, step }, replace: false };
}

/** Frames held after a window arrives: in time order, one per instant, none older than `keep` seconds before `t`. */
export function mergeFrames(held: readonly LookFrame[], incoming: readonly LookFrame[], t: number, keep = 1): LookFrame[] {
  const byTime = new Map<number, LookFrame>();
  for (const f of [...held, ...incoming]) if (f.t >= t - keep) byTime.set(f.t, f);
  return [...byTime.values()].sort((a, b) => a.t - b.t);
}

const lerp = (a: number, b: number, k: number) => a + (b - a) * k;
const num = (a: number | undefined, b: number | undefined, k: number) => (a === undefined || b === undefined ? a : lerp(a, b, k));
const hex = (c: string) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));
const two = (v: number) => Math.round(v).toString(16).padStart(2, "0");
/** Two screen colours mixed (`#rrggbb`). */
export function mixHex(a: string, b: string, k: number): string {
  if (a === b || !/^#[0-9a-f]{6}$/i.test(a) || !/^#[0-9a-f]{6}$/i.test(b)) return k < 0.5 ? a : b;
  const [x, y] = [hex(a), hex(b)];
  return `#${x.map((v, i) => two(lerp(v, y[i]!, k))).join("")}`;
}

function mixFixture(a: FixtureFrame, b: FixtureFrame | undefined, k: number): FixtureFrame {
  if (!b || k <= 0) return a;
  const out: FixtureFrame = { ...a, colors: a.colors.map((c, i) => mixHex(c, b.colors[i] ?? c, k)) };
  for (const key of ["level", "pan", "tilt", "panDeg", "tiltDeg"] as const) {
    const v = num(a[key], b[key], k);
    if (v !== undefined) out[key] = Math.round(v * 10_000) / 10_000;
  }
  return out;
}

function mixBeam(a: LiveBeam, b: LiveBeam | undefined, k: number): LiveBeam {
  if (!b || k <= 0) return a;
  return { ...a, x: lerp(a.x, b.x, k), y: lerp(a.y, b.y, k), z: lerp(a.z, b.z, k), to: { x: lerp(a.to.x, b.to.x, k), y: lerp(a.to.y, b.to.y, k), z: lerp(a.to.z, b.to.z, k) }, ...(a.angle !== undefined && b.angle !== undefined ? { angle: lerp(a.angle, b.angle, k) } : {}) };
}

/**
 * The frame shown at `t`: between the two frames around it, numbers (pan, tilt, level, beams) and colours mixed by
 * where `t` falls — but colours and level across a step change, a cut; the gobo, the strobe, the step and what is left
 * to other looks from the earlier one. Before the
 * first frame, the first; past the last, the last.
 */
export function frameAt(frames: readonly LookFrame[], t: number): LookFrame | undefined {
  if (!frames.length) return undefined;
  let lo = 0;
  let hi = frames.length - 1;
  if (t <= frames[0]!.t) return frames[0];
  if (t >= frames[hi]!.t) return frames[hi];
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (frames[mid]!.t <= t) lo = mid;
    else hi = mid;
  }
  const [a, b] = [frames[lo]!, frames[hi]!];
  const k = (t - a.t) / (b.t - a.t);
  // another step between the two: a cut, shown as one (the colours of the earlier frame until the next), the heads still glide
  const cut = a.step !== b.step;
  const fixtures: Record<string, FixtureFrame> = {};
  for (const [id, f] of Object.entries(a.fixtures)) {
    const next = b.fixtures[id];
    const mixed = mixFixture(f, next, k);
    fixtures[id] = cut ? { ...mixed, colors: f.colors, ...(f.level === undefined ? {} : { level: f.level }) } : mixed;
  }
  const beams: Record<string, LiveBeam> = {};
  for (const [id, d] of Object.entries(a.beams)) beams[id] = mixBeam(d, b.beams[id], k);
  return { ...a, t, fixtures, beams };
}

/** The screen colours of a frame, fixture by fixture, as the stage plan takes them. */
export const frameColors = (f: LookFrame | undefined): Record<string, string[]> => Object.fromEntries(Object.entries(f?.fixtures ?? {}).map(([id, x]) => [id, x.colors]));

/** The strobing fixtures of a frame, as the stage plan takes them. */
export const frameStrobe = (f: LookFrame | undefined): Record<string, number | null> =>
  Object.fromEntries(Object.entries(f?.fixtures ?? {}).flatMap(([id, x]) => (x.strobe === undefined ? [] : [[id, x.strobe] as const])));

/** How a fixture reads in the list under the plan: lit (by the look or one of its sub-looks), left to other looks, or dark. */
export function fixtureState(f: FixtureFrame | undefined): "untouched" | "dark" | "lit" {
  if (!f) return "untouched";
  if (f.colors.some((c) => c !== "#000000") && (f.level === undefined || f.level > 0)) return "lit";
  return f.untouched ? "untouched" : "dark";
}

/**
 * The most flashes a fixture makes within any one second of these frames (dark to lit, as `fixtureState` reads them; a
 * sliding second, not an average): what the « freeze fast flashes » setting is measured on — every fixture of the
 * frames, sub-looks and raw channels included. Give it the frames held with the new ones: a burst across two answers.
 */
export function framesFlashRate(frames: readonly LookFrame[]): number {
  if (frames.length < 2) return 0;
  let worst = 0;
  for (const id of Object.keys(frames[0]!.fixtures)) {
    const flashes: number[] = [];
    let lit = fixtureState(frames[0]!.fixtures[id]) === "lit";
    for (const f of frames.slice(1)) {
      const now = fixtureState(f.fixtures[id]) === "lit";
      if (now && !lit) flashes.push(f.t);
      lit = now;
    }
    for (let a = 0, b = 0; b < flashes.length; b++) {
      while (flashes[b]! - flashes[a]! >= 1 - 1e-9) a++;
      worst = Math.max(worst, b - a + 1);
    }
  }
  return worst;
}

/** Whether frames this fast flash beyond the photosensitive limit (WCAG 2.3.1, as the other previews). */
export const flashesTooFast = (frames: readonly LookFrame[]): boolean => framesFlashRate(frames) > MAX_FLASHES_PER_SECOND;

/** The shortest time (s) the colour step held in these frames; Infinity without a change. */
export function shortestStep(frames: readonly LookFrame[]): number {
  let shortest = Infinity;
  let since: number | undefined;
  for (let i = 1; i < frames.length; i++) {
    if (frames[i]!.step === frames[i - 1]!.step) continue;
    if (since !== undefined) shortest = Math.min(shortest, frames[i]!.t - since);
    since = frames[i]!.t;
  }
  return shortest;
}

/** The frame step for a chase: the finer one when a step lasts less than two ordinary frames. */
export const stepForChase = (frames: readonly LookFrame[]): number => (shortestStep(frames) < 2 * VISU_STEP ? VISU_FINE_STEP : VISU_STEP);

/** A chase faster than the finer frames show (a step shorter than two of them): some steps are not shown. */
export const chaseTooFast = (frames: readonly LookFrame[]): boolean => shortestStep(frames) < 2 * VISU_FINE_STEP;

/** After an answer, how long (ms) before the next ask: the server's gap after a frame, a short wait when it was busy, longer after a refusal. */
export const ASK_GAP_MS = 25;
export const BUSY_RETRY_MS = 50;
export const REFUSED_RETRY_MS = 1000;
/** The server's « busy: try again » (look.frames called too soon after another). */
export const isBusy = (message: string): boolean => /réessayer|try again/i.test(message);
export const waitAfter = (outcome: { ok: true } | { error: string }): number => ("ok" in outcome ? ASK_GAP_MS : isBusy(outcome.error) ? BUSY_RETRY_MS : REFUSED_RETRY_MS);
