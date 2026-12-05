/**
 * What a look's frames show, fixture by fixture (docs/specs/ui-dashboards.md, « Visualiser »): the buffers a look sampled
 * alone renders (ShowRuntime.sampleLook) read back by the functions the live stage reads the output with — the screen
 * colours (dimmer applied), the strobing fixtures and where the beams go (Venue.displayColors, strobing, beams) — plus
 * each moving head's pan/tilt (Venue.sentPosition) and each dimmer's level. Nothing is worked out twice.
 */
import { z } from "zod";
import { projectedGobo } from "../venue/gobo-projection.js";
import type { GoboImageKey } from "../venue/gobo-image.js";
import { UNBOUNDED_TAP_BOUNDS } from "../timing/tempo.js";
import type { Zone } from "../venue/stage.js";
import type { LiveBeam, Venue } from "../venue/venue.js";

/** The window asked of `look.frames`: frames every `step` seconds from `from` to `from + span` after the launch. */
export const LOOK_FRAMES_MAX = 41;
/** The least time (ms) between the end of one look.frames call and the next: the engine thread breathes. */
export const LOOK_FRAMES_GAP_MS = 25;
export const LookFramesWindowSchema = z
  .object({
    from: z.number().min(0).max(86_400).default(0).describe("seconds after the launch of the first frame"),
    span: z.number().min(0).max(30).default(4).describe("seconds the window lasts"),
    step: z.number().min(0.02).max(5).default(0.1).describe("seconds between two frames"),
    bpm: z.number().min(UNBOUNDED_TAP_BOUNDS.min).max(UNBOUNDED_TAP_BOUNDS.max).optional().describe("the tempo to time the frames at (the reply's `bpm`, kept until the start again); the clock's when absent"),
    at: z.number().min(0).max(86_400).optional().describe("mode live: the seconds since the launch the viewer is at (the launch is put that long ago); `from` when absent"),
  })
  .refine((w) => Math.floor(w.span / w.step + 1e-9) + 1 <= LOOK_FRAMES_MAX, { message: `at most ${LOOK_FRAMES_MAX} frames: a longer step or a shorter span` });
export type LookFramesWindow = z.infer<typeof LookFramesWindowSchema>;

/** The instants of a window, in seconds after the launch (rounded to the millisecond: a frame time asked twice is one). */
export function windowTimes(w: LookFramesWindow): number[] {
  const n = Math.floor(w.span / w.step + 1e-9) + 1;
  return Array.from({ length: n }, (_, k) => Math.round((w.from + k * w.step) * 1000) / 1000);
}

/** One fixture on one frame. `pan`/`tilt`: normalised (0..1, inversions undone); `panDeg`/`tiltDeg`: in degrees of its travel. */
export interface FixtureFrame {
  colors: string[];
  level?: number;
  pan?: number;
  tilt?: number;
  panDeg?: number;
  tiltDeg?: number;
  gobo?: GoboImageKey;
  strobe?: number | null;
  /** Left to the other looks on this frame (no cell painted, no raw channel, not moved). */
  untouched?: true;
}
export interface LookFrame {
  t: number;
  /** The colour step played (0-based), for a look of more than one step. */
  step?: number;
  fixtures: Record<string, FixtureFrame>;
  beams: Record<string, LiveBeam>;
}

const r4 = (v: number) => Math.round(v * 10_000) / 10_000;
const r1 = (v: number) => Math.round(v * 10) / 10;

/** Reads one sampled frame; `only`: those fixtures only (the look's and its sub-looks', in « Seul »). */
export function readLookFrame(venue: Venue, sample: { at: number; step?: number; buffers: readonly Uint8Array[]; untouched: readonly string[] }, zones: Zone[], only?: ReadonlySet<string>): LookFrame {
  const { buffers } = sample;
  const colors = venue.displayColors(buffers, only);
  const strobe = venue.strobing(buffers, only);
  const left = new Set(sample.untouched);
  const fixtures: Record<string, FixtureFrame> = {};
  for (const patch of venue.fixtures.list()) {
    if (only && !only.has(patch.id)) continue;
    const r = venue.resolve(patch.id);
    const buf = buffers[patch.universe - 1];
    if ("error" in r || !buf) continue;
    const out: FixtureFrame = { colors: colors[patch.id] ?? [] };
    const absent = venue.absent.has(patch.id);
    if (r.dimmers.length) out.level = absent ? 0 : r4(Math.max(...r.dimmers.map((o) => (buf[patch.address - 1 + o] ?? 0) / 255)));
    if (r.pan || r.tilt) {
      const at = venue.sentPosition(r, buf);
      if (at.pan !== undefined) Object.assign(out, { pan: r4(at.pan), panDeg: r1(at.pan * r.panMax) });
      if (at.tilt !== undefined) Object.assign(out, { tilt: r4(at.tilt), tiltDeg: r1(at.tilt * r.tiltMax) });
    }
    const gobo = r.goboWheels && !absent ? projectedGobo(r.goboWheels, buf, patch.address - 1) : undefined;
    if (gobo) out.gobo = gobo;
    if (patch.id in strobe) out.strobe = strobe[patch.id]!;
    if (left.has(patch.id)) out.untouched = true;
    fixtures[patch.id] = out;
  }
  return { t: sample.at, ...(sample.step === undefined ? {} : { step: sample.step }), fixtures, beams: venue.beams(buffers, zones, only) };
}
