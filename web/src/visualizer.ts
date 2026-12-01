/**
 * The look editor's visualizer (docs/specs/ui-dashboards.md, « Visualiser »), the part with no React: its clock (time
 * injectable), the windows of frames it asks of the server (`look.frames`, computed by the show's own frame code) and
 * the frame shown between two of them. Nothing here works a light out: the server's frames are only played in time.
 */
import type { FixtureFrame, LookFrame } from "../../src/plugins/light/show/look-frames.js";
import type { LiveBeam } from "../../src/plugins/light/venue/venue.js";

/** Seconds between two frames asked, seconds a window lasts, and how early (seconds) the next one is asked. */
export const VISU_STEP = 0.1;
export const VISU_SPAN = 4;
export const VISU_LEAD = 1.5;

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
 * The window to ask next while playing at `t`: the one after the last frame held, once `t` comes within `lead` of it.
 * `refused`: the start of a window the server refused for this edit, not asked again (the next edit asks afresh).
 */
export function nextWindow(frames: readonly LookFrame[], t: number, refused?: number, lead = VISU_LEAD, step = VISU_STEP, span = VISU_SPAN): FramesWindow | undefined {
  const last = frames.at(-1);
  if (!last || t < last.t - lead) return undefined;
  const from = ms(last.t + step);
  return from === refused ? undefined : { from, span, step };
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
 * where `t` falls; the gobo, the strobe, the step and what is left to other looks from the earlier one. Before the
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
  const fixtures: Record<string, FixtureFrame> = {};
  for (const [id, f] of Object.entries(a.fixtures)) fixtures[id] = mixFixture(f, b.fixtures[id], k);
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
