/**
 * How the looks playing on one fixture combine into a frame (docs/specs/engine-effects-timing.md): raw channels
 * laid as layers over what the show holds (`rawOver`), colours merged « last » or « highest » (`mergeColors`), and
 * weighted colour sheets added up and shared out in a crossfade (`addWeighted`, `settle`). Pure: no venue, no
 * DMX, so the venue (toDmx) and the fadeable tracks (tracks.ts) read the same rules without importing each other.
 */
import type { ColorComponent } from "./qxf-import.js";

/** Which emitters carry an auto-white look's light: true for an unmerged RGBW sample. */
export const AUTO_WHITE = Symbol("autoWhite");
/** A whole-fixture colour whose RGBW heads have their own emitter mix. */
const RGBW_WHOLE = Symbol("rgbwWhole");
export type Color = Partial<Record<ColorComponent, number>> & {
  [AUTO_WHITE]?: true | ReadonlySet<ColorComponent>;
  [RGBW_WHOLE]?: { heads: ReadonlySet<number>; rgb: Color; rgbw: Color };
}; // components 0..1

/** A whole-fixture fallback with different emitter mixes for RGBW heads and all others. */
export function rgbwWhole(rgb: Color, rgbw: Color, heads: ReadonlySet<number>): Color {
  return { ...rgb, [RGBW_WHOLE]: { heads, rgb, rgbw } };
}

/** The emitter mix of a whole-fixture colour on a particular head. */
export function wholeColorAt<T extends Color | undefined>(whole: T, head: number): Color | T {
  const mixes = whole?.[RGBW_WHOLE];
  if (!mixes || head === -1) return whole;
  return mixes.heads.has(head) ? mixes.rgbw : mixes.rgb;
}

/** Apply the same operation to the two emitter mixes of a whole-fixture colour. */
export function mapRgbwWhole(color: Color, map: (color: Color) => Color): Color {
  const mixes = color[RGBW_WHOLE];
  return mixes ? rgbwWhole(map(mixes.rgb), map(mixes.rgbw), mixes.heads) : map(color);
}

/** Combine the matching emitter mixes independently when merging colours from the same fixture. */
function mergeRgbwWhole(out: Color, a: Color, b: Color, merge: (a: Color, b: Color) => Color): Color {
  const left = a[RGBW_WHOLE];
  const right = b[RGBW_WHOLE];
  const mixes = left ?? right;
  return mixes ? rgbwWhole(out, merge(left?.rgbw ?? a, right?.rgbw ?? b), mixes.heads) : out;
}

/**
 * One look's write on a raw channel (docs/specs/engine-effects-timing.md, « Fondu des canaux bruts d'un
 * look »): its DMX value, the fade weight of its look, the look, and the sheet it rides on — a crossfade
 * and the looks it replaces share one sheet, every other look has its own. `level` (1 when absent): what
 * the groups including the look give it on this fixture (ShowRuntime.lookLevelOn, T35) — it doses the
 * look's light once, like its weight: its dimmer, or its colours when it doses itself by them.
 */
export interface RawWrite {
  value: number;
  weight: number;
  look: string;
  sheet: string;
  level?: number;
  rank?: number;
  queued?: boolean;
  /** Its look stays dark without a colour (look.dimmerAlone « dark »): on a dimmer, it counts only as far as another look colours the fixture. */
  darkAlone?: boolean;
}

/**
 * What gives a fixture a colour for a look staying dark without one (look.dimmerAlone « dark »), the one rule of
 * venue.toDmx and composeTracks: a raw write on its colour wheel, or above 0 on a colour level of one of its full heads
 * (`body`: not an accent head, a halo; not a function past a capped channel's ceiling). Painting counts through
 * `paintsBody`.
 */
export interface ColourGivers {
  body: ReadonlySet<number>;
  wheel?: number | undefined;
  isFunction: (offset: number, value: number) => boolean;
}
export const givesColour = (g: ColourGivers, offset: number, value: number): boolean =>
  offset === g.wheel || (g.body.has(offset) && value > 0 && !g.isFunction(offset, value));
/** A look's painting colours the fixture when it reaches a full head (head -1 is the whole fixture), not an accent head alone. */
export const paintsBody = (heads: ReadonlyMap<number, unknown> | undefined, accent: ReadonlySet<number>): boolean =>
  [...(heads?.keys() ?? [])].some((h) => !accent.has(h));

/**
 * The colour a fixture is given, from the weight of each look colouring it (look → weight): `present` as soon as one
 * does, even at weight 0 (a colour look launched with a fade); `weight` their sum, at most 1 (a crossfade between two
 * colour looks keeps 1).
 */
export function colourCover(weights: ReadonlyMap<string, number>): { present: boolean; weight: number } {
  let sum = 0;
  for (const w of weights.values()) sum += Math.max(0, w);
  return { present: weights.size > 0, weight: Math.min(1, sum) };
}

/**
 * The raw dimmer writes of the looks that stay dark without a colour (look.dimmerAlone « dark »): left out while
 * nothing colours the fixture; once something does, their value is dosed by the colour's weight, never their own
 * weight (that would lift them over the held byte: a peak above their level in a fade). The other writes as they are.
 */
export function darkAloneWrites(writes: readonly RawWrite[], cover: { present: boolean; weight: number }): RawWrite[] {
  return writes.flatMap((x) => (!x.darkAlone ? [x] : !cover.present ? [] : [cover.weight >= 1 ? x : { ...x, value: x.value * cover.weight }]));
}

/**
 * A dosed raw channel (a dimmer or colour offset) over what the show holds there, composed like layers.
 * Each sheet is a layer: its opacity is its weight (at most 1) and its value the weighted mean of its
 * writes (a crossfade inside it goes from one value to the other without a dip). The `held` byte
 * lies under all of them: the result is held × (1 − combined opacity) + combined opacity × the highest
 * layer value, each value weighted by its opacity against the most opaque layer. So a look fading in
 * or out crosses from the held byte to its level and back instead of starting from black; looks that
 * do not cross keep the highest at full (HTP), a look just arriving cannot jump over one already
 * there, and an unrelated look writing 0 does not dig into a crossfade.
 */
export function rawOver(writes: readonly RawWrite[], held: number): number {
  const sheets = new Map<string, { dosed: number; weight: number }>();
  for (const x of writes) {
    const w = Math.max(0, x.weight);
    const sheet = sheets.get(x.sheet) ?? { dosed: 0, weight: 0 };
    sheet.dosed += x.value * w;
    sheet.weight += w;
    sheets.set(x.sheet, sheet);
  }
  const layers = [...sheets.values()].filter((l) => l.weight > 0).map((l) => ({ opacity: Math.min(1, l.weight), value: l.dosed / l.weight }));
  if (!layers.length) return held;
  const opacity = 1 - layers.reduce((clear, l) => clear * (1 - l.opacity), 1);
  const top = Math.max(...layers.map((l) => l.opacity));
  const value = Math.max(...layers.map((l) => (l.value * l.opacity) / top));
  return held * (1 - opacity) + opacity * value;
}

/**
 * The byte held under a raw dimmer: the show's own (`kept`) unless a look dosing by its dimmer writes
 * it — that one rises from what else lights the fixture (`underOwnDimmer`), and the held byte goes
 * back up to the show's as the looks dosing by their colours on that dimmer gain weight. In absolute
 * terms, never a mean of the writers: two looks of each kind started in the same frame do not jump.
 */
export function heldUnderDimmer(writes: readonly RawWrite[], kept: number, underOwnDimmer: number | undefined, byColour: (look: string) => boolean): number {
  if (underOwnDimmer === undefined || writes.every((x) => byColour(x.look))) return kept;
  const colourWeight = Math.min(1, writes.reduce((sum, x) => sum + (byColour(x.look) ? Math.max(0, x.weight) : 0), 0));
  return underOwnDimmer + (kept - underOwnDimmer) * colourWeight;
}

/**
 * The dimmer of a fixture driven by machine channels (a wheel, a macro: a colour that cannot scale),
 * from the looks' machine weight `machine` and the weight `selfDosed` (at most 1) of the looks that
 * dose themselves there (painting it, or writing its own dimmer or colours). Continuous everywhere
 * but at the origin (a machine look and a self-dosing look started together jump to about half in
 * one frame: no formula without memory avoids it, docs/specs/engine-effects-timing.md):
 * 1 while the machine weight is 0 and something doses itself (a look coming in over a lit fixture
 * takes nothing from it), the machine weight alone when nothing else is there, 1 when what doses
 * itself is at full — in between, the machine's share eases from one to the other.
 */
export function machineFade(machine: number, selfDosed: number): number {
  if (machine + selfDosed <= 0) return 0;
  return 1 - (1 - machine) * (1 - selfDosed) * (machine / (machine + selfDosed));
}

/**
 * Whether a look's `level` (the groups including it, T35) doses its raw write on a channel, given how the look
 * doses its light on that fixture — once, like its weight: on the dimmer of a look dosing itself by it (it writes
 * the dimmer, no colour, paints nothing there), on the colours of any other; never on a machine channel.
 * venue.toDmx and dmx.explain read this one rule.
 */
export function rawLevelApplies(channel: "dimmer" | "colour" | "machine", look: { byColour: boolean; byDimmer: boolean }): boolean {
  if (channel === "dimmer") return !look.byColour;
  if (channel === "colour") return look.byColour || !look.byDimmer;
  return false;
}

/**
 * The value a machine channel (a wheel, a prism, a macro, a speed) holds, verbatim: the last launched wins, like a colour
 * and the movement (decision of 2026-11-30). Active writers have priority over any queue. Within either class the
 * launch rank wins, even when several outgoing looks were released in group member order.
 */
export function rawValue(writes: readonly RawWrite[]): number {
  let winner: RawWrite | undefined;
  for (const write of writes) {
    if (!winner || (Boolean(write.queued) === Boolean(winner.queued)
      ? (write.rank ?? 0) >= (winner.rank ?? 0)
      : !write.queued)) winner = write;
  }
  return winner?.value ?? 0;
}

/** fixtureId → head (-1 = whole fixture) → colour: the colours of a frame (AttributeFrame.colors) or of one look. */
export type FrameColors = Map<string, Map<number, Color>>;

/** How the colours of several looks playing on the same fixture combine (show setting `looksMerge`). */
export type LooksMerge = "last" | "highest";

/** After mixing, keep the auto-white marker on the emitters whose light still comes from an opted-in look. */
export function retainAutoWhite(out: Color, a: Color | undefined, b: Color | undefined, highest = false): void {
  const owns = (source: Color | undefined, component: ColorComponent, value: number): boolean => {
    const marker = source?.[AUTO_WHITE];
    const level = source?.[component] ?? 0;
    return (marker === true || marker?.has(component) === true) && level > 0 && (!highest || level === value);
  };
  if (!a?.[AUTO_WHITE] && !b?.[AUTO_WHITE]) return;
  const emitters = new Set<ColorComponent>();
  for (const [component, value] of Object.entries(out) as [ColorComponent, number][]) {
    if (value > 0 && (owns(a, component, value) || owns(b, component, value))) emitters.add(component);
  }
  if (emitters.size) out[AUTO_WHITE] = emitters;
}

/** Each colour component at the higher of the two. */
export const brighter = (a: Color, b: Color): Color => {
  const { [AUTO_WHITE]: _autoWhite, ...out } = a[RGBW_WHOLE]?.rgb ?? a;
  for (const [k, v] of Object.entries(b) as [ColorComponent, number][]) out[k] = Math.max(out[k] ?? 0, v);
  retainAutoWhite(out, a, b, true);
  return mergeRgbwWhole(out, a, b, brighter);
};

/**
 * One look's colours onto what the looks before it painted: « last », the last one started covers
 * the others on every head it reaches (a whole-fixture colour: all of them); « highest », each colour component keeps the highest value (two looks
 * add up, black never darkens). A whole fixture (head -1) and its heads combine as toDmx reads them:
 * a head shows its own colour, else the whole fixture's.
 */
export function mergeColors(into: FrameColors, from: FrameColors, how: LooksMerge): void {
  for (const [fixture, heads] of from) {
    const dst = into.get(fixture);
    if (!dst || how === "last") {
      // « last »: the later look covers every head it reaches; a whole-fixture colour reaches them all (an accent it
      // does not paint was spelt out of it by Venue.followAccents, and keeps what the looks before painted there)
      if (!dst || heads.has(-1)) into.set(fixture, new Map(heads));
      else for (const [h, c] of heads) dst.set(h, c);
      continue;
    }
    const whole = heads.get(-1);
    for (const [h, c] of heads) {
      if (h === -1) continue;
      const base = dst.get(h) ?? wholeColorAt(dst.get(-1), h);
      const wholeHere = wholeColorAt(whole, h);
      dst.set(h, base ? brighter(base, wholeHere ? brighter(c, wholeHere) : c) : c);
    }
    if (whole) {
      for (const [h, c] of dst) if (h !== -1 && !heads.has(h)) dst.set(h, brighter(c, wholeColorAt(whole, h)));
      const before = dst.get(-1);
      dst.set(-1, before ? brighter(before, whole) : whole);
    }
  }
}

interface WeightedColor {
  color: Color;
  weight: number;
}

/** Colours already scaled by their weight, with the weight that painted each cell (a crossfade's looks add up). */
export type WeightedColors = Map<string, Map<number, WeightedColor>>;

function weightedOnHead(heads: ReadonlyMap<number, WeightedColor>, head: number): WeightedColor | undefined {
  const own = heads.get(head);
  if (own) return own;
  const whole = heads.get(-1);
  if (!whole) return undefined;
  const color = wholeColorAt(whole.color, head);
  return color === whole.color ? whole : { color, weight: whole.weight };
}

/** A sheet of colours (already scaled by `weight`) as weighted colours. */
export function weighted(colors: FrameColors, weight: number): WeightedColors {
  return new Map([...colors].map(([fixture, heads]) => [fixture, new Map([...heads].map(([h, color]) => [h, { color, weight }]))]));
}

/**
 * Two weighted sheets laid over each other: where both paint a cell the colours and the weights add up, where
 * one paints it it stays as it is. A head shows its own colour, else the whole fixture's, as toDmx reads them:
 * the sum is taken on what each sheet shows for that head.
 */
export function addWeighted(a: WeightedColors, b: WeightedColors): WeightedColors {
  const out: WeightedColors = new Map();
  const add = (x: Color, y: Color): Color => {
    const sum: Color = {};
    for (const k of new Set([...Object.keys(x), ...Object.keys(y)]) as Set<ColorComponent>) sum[k] = (x[k] ?? 0) + (y[k] ?? 0);
    retainAutoWhite(sum, x, y);
    return mergeRgbwWhole(sum, x, y, add);
  };
  for (const fixture of new Set([...a.keys(), ...b.keys()])) {
    const ha = a.get(fixture);
    const hb = b.get(fixture);
    if (!ha || !hb) {
      out.set(fixture, new Map(ha ?? hb));
      continue;
    }
    const heads = new Map<number, WeightedColor>();
    for (const h of new Set([...ha.keys(), ...hb.keys()])) {
      const x = weightedOnHead(ha, h);
      const y = weightedOnHead(hb, h);
      const c = x && y ? { color: add(x.color, y.color), weight: x.weight + y.weight } : (x ?? y);
      if (c) heads.set(h, c);
    }
    out.set(fixture, heads);
  }
  return out;
}

/**
 * Weighted sheets as plain colours (docs/specs/engine-effects-timing.md, « Fondu enchaîné »): a cell whose weights
 * add up past 1 is shared out, so it is never brighter than the brighter of the looks on it; below 1 it keeps its
 * weight (a dip, or the tail of a look that is leaving).
 */
export function settle(w: WeightedColors): FrameColors {
  const out: FrameColors = new Map();
  for (const [fixture, heads] of w) {
    out.set(
      fixture,
      new Map(
        [...heads].map(([h, { color, weight }]) => {
          const k = 1 / Math.max(1, weight);
          const settledColor = mapRgbwWhole(color, (mix) => {
            const scaled: Color = Object.fromEntries(Object.entries(mix).map(([c, v]) => [c, Math.min(1, (v ?? 0) * k)]));
            if (mix[AUTO_WHITE]) scaled[AUTO_WHITE] = mix[AUTO_WHITE];
            return scaled;
          });
          return [h, settledColor];
        }),
      ),
    );
  }
  return out;
}

/**
 * The part of a weighted sheet on the heads `of` shows (those it paints, or all of a fixture it paints whole: a head
 * shows its own colour, else the fixture's, as toDmx reads them), and the rest. A whole-fixture colour of the sheet
 * is copied to the heads `of` paints, and stays in the rest for the heads it does not.
 */
export function splitByShown(w: WeightedColors, of: FrameColors): { inside: WeightedColors; outside: WeightedColors } {
  const inside: WeightedColors = new Map();
  const outside: WeightedColors = new Map();
  for (const [fixture, heads] of w) {
    const shown = of.get(fixture);
    if (!shown) {
      outside.set(fixture, heads);
    } else if (shown.has(-1)) {
      inside.set(fixture, heads);
    } else {
      const own = new Map<number, WeightedColor>();
      for (const h of shown.keys()) {
        const color = weightedOnHead(heads, h);
        if (color) own.set(h, color);
      }
      if (own.size) inside.set(fixture, own);
      const rest = new Map([...heads].filter(([h]) => !shown.has(h)));
      if (rest.size) outside.set(fixture, rest);
    }
  }
  return { inside, outside };
}

/** A 8- or 16-bit channel pair. */
export interface CoarseFine {
  coarse: number;
  fine?: number;
}

/**
 * One look painting a fixture on a frame, in the order the looks are laid (look.fixtureColour « off »): the heads it
 * paints (-1: the whole fixture), whether it turns the fixture off (`turnsOff`, at any weight: its black is no colour) and
 * does so at full weight (`off`: only then can its black hold the dimmer and the shutter), and whether any colour it gives
 * there is above 0 (`positive`).
 */
export interface FixturePaint {
  look: string;
  heads: readonly number[];
  turnsOff: boolean;
  off: boolean;
  positive: boolean;
}

/**
 * Whether the black of a look turning a fixture off is on top of every head sharing its dimmer or shutter (docs/specs/
 * engine-effects-timing.md, « Couleur par appareil »): « last », the last look laid on each head is one turning it off
 * (a whole-fixture paint reaches an accent head only when it follows: `noFollow`); « highest », no other look gives the
 * fixture a colour above 0. This is condition (a): venue.toDmx turns the fixture off only if, besides, nothing is left
 * lit once it is composed (condition (b), raw channels, residues of fades and wheels included).
 * `heads`: every head of the fixture, accents included, or [-1] for one without heads.
 */
export function offWins(heads: readonly number[], noFollow: ReadonlySet<number>, paints: readonly FixturePaint[], merge: LooksMerge): boolean {
  if (!paints.some((p) => p.off)) return false;
  if (merge === "highest") return !paints.some((p) => !p.off && p.positive);
  return heads.every((h) => {
    let winner: FixturePaint | undefined;
    for (const p of paints) if (p.heads.includes(h) || (p.heads.includes(-1) && !noFollow.has(h))) winner = p;
    return winner?.off === true;
  });
}
