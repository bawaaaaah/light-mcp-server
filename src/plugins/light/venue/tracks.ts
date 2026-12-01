/**
 * Fadeable tracks (T5, docs/specs/engine-effects-timing.md, « Pistes fondables »): on a fixture whose tracks are
 * enabled, the user says channel by channel which ones follow the transitions (entry, exit, crossfade) and which
 * ones jump. Pure: the venue resolves the names into offsets (`tracksOf`), the runtime hands every look touching
 * the fixture as one layer (`TrackLayer`: its values at full and its weight), and `composeTracks` lays them,
 * channel by channel, with no memory from one frame to the next.
 *
 * - A fading channel is composed from the layers' opacities: the dimmer from black; a colour, under a fading
 *   dimmer, at its weighted mean (the dimmer carries the fade, so a painted look alone is dosed once); any other
 *   channel (zoom, focus, a speed) glides from one value to the other and holds while a look leaves alone.
 * - An unchecked raw machine channel goes to the last launched look, at mid-fade when it comes in with a fade, and a
 *   look leaving keeps it to the end of its exit fade, even over an active look launched before it (`machineWinner`).
 *   A jumping light channel or a protected transition uses dominance by weight (`dominantLayer`).
 * - The painted colour wheel of a lamp follows `wheelFrame` (T18). A raw wheel write takes precedence and jumps.
 * - Pan and tilt are never written here (T25, the motion layer, glides the logical position): their offsets are no
 *   layer's and no key of the result; `motion` only declares, per axis, whether it glides or cuts.
 */
import type { ColorComponent, FixtureDefinition, FixtureMode } from "./qxf-import.js";
import type { FadeRangeRule, TrackOverrides } from "./overrides.js";
import type { WheelFrame } from "./color-wheel.js";
import { aboveCeiling } from "./heads.js";
import { colourCover, givesColour, paintsBody, rawOver, wholeColorAt, type Color, type CoarseFine, type ColourGivers, type LooksMerge } from "./frame-merge.js";
import { say } from "../../../core/lang.js";

/** What the engine reads of a fixture's enabled tracks: the offsets that fade (coarse and fine) and, per axis, what the motion layer does. */
export interface ResolvedTracks {
  fade: ReadonlySet<number>;
  ranges?: ReadonlyMap<number, FadeRangeRule[]>;
  /** A coarse channel's fine one (offsets), when the mode has it: a ticked pair glides as one 16-bit value. */
  fine: ReadonlyMap<number, number>;
  /** Read by the motion layer (T25): « glide » for a ticked axis, « cut » for an unticked one, at a change of owner. */
  motion: { pan?: "glide" | "cut"; tilt?: "glide" | "cut" };
}

/**
 * A fixture's tracks from its merged overrides: undefined unless enabled (the engine as before). A channel is named
 * as in the definition; a fine channel follows its coarse one (the last channel before it of the same attribute and
 * colour); a name the mode does not have is ignored here (the command refuses it).
 */
export function tracksOf(def: FixtureDefinition, mode: FixtureMode, tracks: TrackOverrides | undefined): ResolvedTracks | undefined {
  if (!tracks?.enabled) return undefined;
  const names = new Set(tracks.fade ?? []);
  const fade = new Set<number>();
  const motion: ResolvedTracks["motion"] = {};
  const coarse = new Map<string, { name: string; offset: number }>();
  const fine = new Map<number, number>();
  mode.channels.forEach((name, offset) => {
    const ch = def.channels.get(name);
    const kind = `${ch?.attribute ?? "other"}:${ch?.color ?? ""}`;
    const of = ch?.fine ? coarse.get(kind) : undefined;
    if (of && !fine.has(of.offset)) fine.set(of.offset, offset);
    const own = ch?.fine ? of?.name : name;
    if (!ch?.fine) coarse.set(kind, { name, offset });
    if (own !== undefined && names.has(own)) fade.add(offset);
    if (ch && !ch.fine && (ch.attribute === "pan" || ch.attribute === "tilt")) motion[ch.attribute] ??= names.has(name) ? "glide" : "cut";
  });
  return { fade, fine, motion };
}

/**
 * Why a list of channel names cannot be ticked on a model, in words, or undefined: a name its definition does not have,
 * or a fine channel (it follows its coarse one). venue.tracks.put and venue.fixture.put refuse it alike.
 */
export function trackNamesProblem(def: FixtureDefinition, names: readonly string[]): string | undefined {
  const coarse = [...def.channels.values()].filter((c) => !c.fine).map((c) => c.name);
  const unknown = names.filter((n) => !coarse.includes(n));
  if (!unknown.length) return undefined;
  return say(
    `pas un canal de ${def.manufacturer} ${def.model} (ou un canal fin, qui suit son canal) : ${unknown.join(", ")} ; canaux : ${coarse.join(", ")}`,
    `not a channel of ${def.manufacturer} ${def.model} (or a fine channel, which follows its coarse one): ${unknown.join(", ")}; channels: ${coarse.join(", ")}`,
  );
}

/** What a channel is to the tracks editor: the light (dimmer, colour), the position, the colour wheel, or anything else. */
export type TrackKind = "dimmer" | "colour" | "position" | "wheel" | "other";

/** The fields of a resolved fixture the tracks read (venue.ts ResolvedFixture satisfies it). */
export interface TrackFixture {
  def: FixtureDefinition;
  mode: FixtureMode;
  heads: ReadonlyMap<number, Partial<Record<ColorComponent, number>>>;
  accent: ReadonlySet<number>;
  /** Colour channel offset → highest value a painted colour may write there (a colour channel cut into functions). */
  colourCeil: ReadonlyMap<number, number>;
  follow: boolean;
  dimmers: readonly number[];
  pan?: CoarseFine | undefined;
  tilt?: CoarseFine | undefined;
  wheel?: { offset: number } | undefined;
  lampOnly: boolean;
  levelDimmer: boolean;
  shutterOpen: ReadonlyMap<number, number>;
}

/** The pan/tilt offsets (coarse and fine) of a moving head: never a layer's, never composed here. */
export function motionOffsets(r: Pick<TrackFixture, "pan" | "tilt">): Set<number> {
  const out = new Set<number>();
  for (const p of [r.pan, r.tilt]) {
    if (!p) continue;
    out.add(p.coarse);
    if (p.fine !== undefined) out.add(p.fine);
  }
  return out;
}

/**
 * What raw writes at `offsets` do to a moving head's pan/tilt channels (T25, question 6): the channels placed (the
 * coarse one written: the motion layer takes them as a look's claim) and those whose fine channel alone is written
 * (it places nothing since the layer writes coarse and fine together). Channel axes, before any swap.
 */
export function rawMotionAxes(r: Pick<TrackFixture, "pan" | "tilt">, offsets: ReadonlySet<number>): { placed: ("pan" | "tilt")[]; fineOnly: ("pan" | "tilt")[] } {
  const placed: ("pan" | "tilt")[] = [];
  const fineOnly: ("pan" | "tilt")[] = [];
  for (const axis of ["pan", "tilt"] as const) {
    const ch = r[axis];
    if (!ch) continue;
    if (offsets.has(ch.coarse)) placed.push(axis);
    else if (ch.fine !== undefined && offsets.has(ch.fine)) fineOnly.push(axis);
  }
  return { placed, fineOnly };
}

/**
 * The raw writes a fixture with tracks keeps verbatim, outside its layers: pan/tilt (the motion layer's) and offsets past
 * its mode (a neighbour's addresses: written as on any fixture, never composed here).
 */
export function verbatimOffsets(r: Pick<TrackFixture, "pan" | "tilt" | "mode">): (offset: number) => boolean {
  const motion = motionOffsets(r);
  const size = r.mode.channels.length;
  return (o) => motion.has(o) || o >= size;
}

/** The channels a user ticks, in the mode's order: fine channels left out (they follow their coarse one). */
export function trackChannels(r: TrackFixture): { offset: number; name: string; attribute: string; kind: TrackKind }[] {
  const motion = motionOffsets(r);
  const colours = new Set<number>();
  for (const comps of r.heads.values()) for (const off of Object.values(comps)) colours.add(off);
  return r.mode.channels.flatMap((name, offset) => {
    const ch = r.def.channels.get(name);
    if (ch?.fine) return [];
    const kind: TrackKind = motion.has(offset) ? "position" : r.dimmers.includes(offset) ? "dimmer" : colours.has(offset) ? "colour" : r.lampOnly && r.wheel?.offset === offset ? "wheel" : "other";
    return [{ offset, name, attribute: ch?.attribute ?? "other", kind }];
  });
}

/**
 * One look on a fixture with tracks: its values at full and its weight. `sheet` and `weight` are those of its raw
 * writes (show/runtime.ts rawOf: entry × crossfade × exit; a crossfade and the looks it replaces share a sheet).
 * `level`: what the groups including the look give it, per light offset (ShowRuntime.lookLevelOn, T35; missing = 1):
 * an intensity factor, never a fade. `colors`: what it paints there at full (head → colour, -1 the whole fixture),
 * not scaled by its fade. `raw`: its raw channels there (offset → DMX value), pan/tilt left out.
 */
export interface TrackLayer {
  look: string;
  sheet: string;
  weight: number;
  level?: ReadonlyMap<number, number>;
  colors?: ReadonlyMap<number, Color>;
  raw: ReadonlyMap<number, number>;
  queued?: boolean;
  /** A look leaving (`queued`): the weight it had when its exit began (stopped, or released by a crossfade). */
  leftFrom?: number;
  /** Its look stays dark without a colour (look.dimmerAlone « dark »): its raw dimmer counts only as far as a layer colours the fixture. */
  darkAlone?: boolean;
  /** Its look turns the fixture off (look.fixtureColour « off »): it paints black, gives no colour, and at full weight holds the dimmers at 0. */
  off?: boolean;
}

/** One layer's value on one channel, with what places it: its sheet, its weight and its paint order. */
interface Carried {
  sheet: string;
  weight: number;
  value: number;
  order: number;
}

/**
 * Sheets laid from `held` (docs/specs/engine-effects-timing.md, « Pistes fondables »). Inside a sheet the weights
 * add up (opacity min(1, Σw)) and the value is their weighted mean, as in a crossfade. Between sheets: « last »
 * lays every layer at its own place in paint order (v = below × (1 − op) + v × op), the layers of one sheet sharing
 * its opacity: op = w ÷ (1 − the weights of the later layers of that sheet), the weights brought back to 1 when they
 * pass it. Laid next to each other they give the sheet's weighted mean exactly; with another look launched in
 * between, a look leaving through a crossfade stays under it instead of being lifted over it with the incoming one.
 * « highest » keeps the highest value weighed by its opacity (rawOver, the raw channels' own rule). `opacity` is the
 * combined one, 1 − Π(1 − op).
 */
export function overSheets(carried: readonly Carried[], merge: LooksMerge, held: number): { value: number; opacity: number } {
  // the weights of each sheet, added up
  const weights = new Map<string, number>();
  for (const c of carried) weights.set(c.sheet, (weights.get(c.sheet) ?? 0) + Math.max(0, c.weight));
  let clear = 1;
  for (const w of weights.values()) clear *= 1 - Math.min(1, w);
  const opacity = 1 - clear;
  if (merge === "highest") return { value: rawOver(carried.map((c) => ({ value: c.value, weight: c.weight, look: "", sheet: c.sheet })), held), opacity };
  const inOrder = [...carried].sort((a, b) => a.order - b.order);
  const later = new Map<string, number>();
  const ops: number[] = [];
  for (let i = inOrder.length - 1; i >= 0; i--) {
    const c = inOrder[i]!;
    const w = Math.max(0, c.weight) / Math.max(1, weights.get(c.sheet)!);
    const above = later.get(c.sheet) ?? 0;
    later.set(c.sheet, above + w);
    ops[i] = above >= 1 ? 0 : Math.min(1, w / (1 - above));
  }
  let value = held;
  inOrder.forEach((c, i) => {
    value = value * (1 - ops[i]!) + c.value * ops[i]!;
  });
  return { value, opacity };
}

/** Omit sheets that cannot contribute to this transition under the active merge policy. */
function visibleCarriers(carried: readonly Carried[], merge: LooksMerge): { visible: readonly Carried[]; floor: number } {
  if (carried.length < 2) return { visible: carried, floor: 0 };
  if (merge === "highest") {
    const sheets = new Map<string, { weight: number; min: number; max: number }>();
    for (const c of carried) {
      const sheet = sheets.get(c.sheet) ?? { weight: 0, min: Infinity, max: -Infinity };
      sheet.weight += Math.max(0, c.weight);
      sheet.min = Math.min(sheet.min, c.value);
      sheet.max = Math.max(sheet.max, c.value);
      sheets.set(c.sheet, sheet);
    }
    // A full HTP sheet cannot lose to one whose every value is lower, even at full opacity.
    const floor = Math.max(...[...sheets.values()].filter(sheet => sheet.weight >= 1).map(sheet => sheet.min));
    return { visible: carried.filter(c => sheets.get(c.sheet)!.max >= floor), floor };
  }
  const total = new Map<string, number>();
  for (const c of carried) total.set(c.sheet, (total.get(c.sheet) ?? 0) + Math.max(0, c.weight));
  const above = new Map<string, number>();
  for (let i = carried.length - 1; i > 0; i--) {
    const c = carried[i]!;
    const sum = (above.get(c.sheet) ?? 0) + Math.max(0, c.weight);
    if (sum >= Math.max(1, total.get(c.sheet)!)) return { visible: carried.slice(i), floor: 0 };
    above.set(c.sheet, sum);
  }
  return { visible: carried, floor: 0 };
}

/**
 * The layer whose value a jumping channel takes — the colour wheel's rule (T18 wheelFrame), so that one behaviour
 * explains both: with « last » only the latest sheet carrying the channel counts (a look started over another takes
 * its jumping channels at once); inside that sheet, or among all with « highest », the heaviest, the later one on
 * equal weights. So a crossfade switches at mid-fade, an entry at once, an exit at its very end. With « last », while
 * the heaviest of the latest sheet is a look leaving under looks of other sheets launched after it, those still
 * cover it (overSheets): the channel stays theirs until the incoming look outweighs it — one jump, not two.
 * `ties: "value"` (a light channel with « highest »): on equal weights the higher value, so that the steady state is
 * the highest as on a fixture without tracks. composeTracks adds, in the sheets carrying the channel, the layers
 * lighting the fixture without it, at the channel's rest value, and hands one entry per look (the two layers of a
 * look started again while it left count as one).
 */
export function dominantLayer<T extends { sheet: string; weight: number; order: number; value?: number }>(carried: readonly T[], merge: LooksMerge, ties: "later" | "value" = "later"): T | undefined {
  const heavier = (x: T | undefined, y: T): T => {
    if (!x) return y;
    const wx = Math.max(0, x.weight);
    const wy = Math.max(0, y.weight);
    if (wy !== wx) return wy > wx ? y : x;
    if (ties === "value" && (y.value ?? 0) !== (x.value ?? 0)) return (y.value ?? 0) > (x.value ?? 0) ? y : x;
    return y.order >= x.order ? y : x;
  };
  if (merge !== "last") return carried.reduce<T | undefined>(heavier, undefined);
  const last = carried.reduce<T | undefined>((x, y) => (!x || y.order >= x.order ? y : x), undefined);
  if (!last) return undefined;
  const top = carried.filter((c) => c.sheet === last.sheet).reduce<T | undefined>(heavier, undefined)!;
  const over = carried.filter((c) => c.sheet !== last.sheet && c.order > top.order);
  return over.length ? dominantLayer(over, merge, ties) : top;
}

/**
 * The writer an unticked raw machine channel (a gobo, a prism, a macro, a speed) takes on a fixture with tracks
 * (decision of 2026-11-30, amended on 2026-12-01): the last launched has priority, but it takes the channel at
 * mid-fade, and a look leaving keeps it to the end of its exit fade. Writes are weighed per look (the two layers of a
 * look started again while it left count as one) and ranked by launch (`order`). From the latest down, the first look
 * that is leaving (`queued`) having begun its exit at half its weight or more (`leftFrom`: it held the channel then),
 * or active at half its weight or more, takes the channel: a look stopped with an exit fade keeps its gobo to the end
 * of that fade, even over a look still playing that was launched before it (amended on 2026-12-01), but one stopped
 * before its own mid-fade never took it and leaves it where it was; a crossfade switches at mid-fade; an outgoing gobo
 * holds while the incoming look does not write it.
 * Failing that (every look still entering, under half), the first launched of them (a look entering alone takes it
 * at once). The show's merge plays no part.
 */
export function machineWinner<T extends { look: string; weight: number; order: number; queued: boolean; leftFrom?: number | undefined }>(writes: readonly T[]): T | undefined {
  if (writes.length <= 1) return writes[0];
  // a look's later layer says where it lies now; Map order is first insertion, so the looks are ranked once below
  const looks = new Map<string, { last: T; weight: number; queued: boolean; leftFrom: number }>();
  for (const w of writes) {
    const seen = looks.get(w.look);
    looks.set(w.look, {
      last: seen && seen.last.order > w.order ? seen.last : w,
      weight: (seen?.weight ?? 0) + Math.max(0, w.weight),
      queued: (seen?.queued ?? true) && w.queued,
      leftFrom: Math.max(seen?.leftFrom ?? 0, w.leftFrom ?? 1),
    });
  }
  const ranked = [...looks.values()].sort((a, b) => a.last.order - b.last.order);
  for (let i = ranked.length - 1; i >= 0; i--) {
    const x = ranked[i]!;
    // a look leaving keeps only what it held when its exit began: one stopped before its mid-fade never took the
    // channel over a look below it, so it does not take it now (no 3 → 5 → 3)
    if ((x.queued && x.leftFrom >= 0.5) || (!x.queued && x.weight >= 0.5)) return x.last;
  }
  // every look still entering, under half: the first launched holds it until a later one weighs half (mid-fade), even
  // when that later one enters faster — never to a look before its half; a look entering alone takes it at once
  return ranked[0]!.last;
}

/**
 * The looks staying dark without a colour (look.dimmerAlone « dark »), on a fixture with tracks, by the rule of a fixture
 * without (frame-merge givesColour, paintsBody, colourCover). While no layer colours the fixture, the dimmer is taken out
 * of their raw channels (the rest of the layer, a gobo, stays); once one does, even at weight 0, the dimmer stays and
 * `dimmerScale` doses its value by the colour's weight (dosing the weight would lift it over its level in a fade).
 */
function darkAloneLayers(r: TrackFixture, given: readonly TrackLayer[]): { layers: readonly TrackLayer[]; dimmerScale: ReadonlyMap<TrackLayer, number> } {
  const dimmerScale = new Map<TrackLayer, number>();
  if (!given.some((l) => l.darkAlone && r.dimmers.some((d) => l.raw.has(d)))) return { layers: given, dimmerScale };
  const givers: ColourGivers = {
    body: new Set([...r.heads].filter(([h]) => !r.accent.has(h)).flatMap(([, comps]) => Object.values(comps))),
    wheel: r.wheel?.offset,
    isFunction: (o, v) => aboveCeiling(r.colourCeil, o, v),
  };
  const weights = new Map<string, number>();
  for (const l of given) if ((!l.off && paintsBody(l.colors, r.accent)) || [...l.raw].some(([o, v]) => givesColour(givers, o, v))) weights.set(l.look, (weights.get(l.look) ?? 0) + Math.max(0, l.weight));
  const cover = colourCover(weights);
  const layers = given.map((l) => {
    if (!l.darkAlone || !r.dimmers.some((d) => l.raw.has(d))) return l;
    if (!cover.present) return { ...l, raw: new Map([...l.raw].filter(([o]) => !r.dimmers.includes(o))) };
    if (cover.weight < 1) dimmerScale.set(l, cover.weight);
    return l;
  });
  return { layers, dimmerScale };
}

const levelOf = (c: Color): number => Math.max(0, ...Object.values(c).map((v) => v ?? 0));

/**
 * The DMX values of one fixture with enabled tracks (`tracks`), from the layers of the looks on it in paint order
 * (bottom → top). `intensity`: the grand master and the DCAs covering the fixture (frame.intensity), on its dimmer,
 * or on its colours when it has none. `wheel`: the frame of its colour wheel (a lamp), whose slot it writes and whose
 * « au noir » factor (`dim`) doses the dimmer. `lit`: a channel fader holds one of its colours up (the show's frame): the
 * fixture is lit at rest, so its dimmer composes from full and its colours carry the fades (below). Never a key for a
 * pan/tilt offset.
 */
export function composeTracks(r: TrackFixture, tracks: ResolvedTracks, given: readonly TrackLayer[], opts: { merge: LooksMerge; intensity: number; wheel?: WheelFrame; lit?: boolean }): Map<number, number> {
  const { layers, dimmerScale } = darkAloneLayers(r, given);
  const out = new Map<number, number>();
  const motion = motionOffsets(r);
  const dimmers = r.dimmers.filter((d) => !motion.has(d));
  const hasDimmer = dimmers.length > 0;
  const colourOf = new Map<number, { head: number; comp: ColorComponent }>();
  for (const [head, comps] of r.heads) for (const [comp, off] of Object.entries(comps) as [ColorComponent, number][]) colourOf.set(off, { head, comp });
  // a raw value above the ceiling of a capped colour channel is a function: that channel is then a machine one (verbatim,
  // never dosed), like the one beside it; up to the ceiling it stays a colour level
  // only the layers writing a function carry it then, as the function filter of toDmx: a colour level written beside it is not carried
  const colourAll = new Set(colourOf.keys());
  const functionOffsets = new Set<number>();
  for (const o of r.colourCeil.keys()) if (layers.some((l) => aboveCeiling(r.colourCeil, o, l.raw.get(o) ?? 0))) functionOffsets.add(o);
  for (const o of functionOffsets) colourOf.delete(o);
  /** On a channel a function wins, only the layers writing a function count: any other (a colour level, a painting, a look that does not touch it) carries nothing there, not even a rest value. */
  const droppedAt = (l: TrackLayer, o: number): boolean => functionOffsets.has(o) && !aboveCeiling(r.colourCeil, o, l.raw.get(o) ?? 0);
  /** A layer writes a colour level on a colour channel: by its own value, so a function on it is a machine write, a level a colour write (as toDmx classes it). */
  const writesColour = (l: TrackLayer, o: number): boolean => colourAll.has(o) && !aboveCeiling(r.colourCeil, o, l.raw.get(o) ?? 0);
  const wheelOffset = r.lampOnly && r.wheel && opts.wheel ? r.wheel.offset : undefined;
  const size = r.mode.channels.length;
  // the offsets this path composes: in the fixture's mode, pan/tilt left out (toDmx writes the others verbatim)
  const own = (o: number) => o < size && !motion.has(o);
  const levelAt = (l: TrackLayer, o: number) => l.level?.get(o) ?? 1;
  /**
   * A layer lights the fixture by itself (`lit`) when it paints it or writes one of its light channels (a dimmer, a
   * colour): only such a layer carries the dimmer. A layer writing machine channels only (a mode, a gobo, a speed) is
   * there too (`present`): it counts in what the colours are shared against and in a jumping channel's rest, and on a
   * fading dimmer it fills, at full, what the lighting layers leave uncovered (below) — it fades in and out like any
   * look, and never raises the dimmer over another look's. A position alone is no layer.
   */
  const lits = new Map(layers.map((l) => [l, (l.colors?.size ?? 0) > 0 || [...l.raw.keys()].some((o) => dimmers.includes(o) || writesColour(l, o))]));
  const lit = (l: TrackLayer) => lits.get(l) ?? false;
  const presents = new Map(layers.map((l) => [l, (l.colors?.size ?? 0) > 0 || [...l.raw.keys()].some(own)]));
  const present = (l: TrackLayer) => presents.get(l) ?? false;
  /**
   * The groups' level of a look (T35), as on a fixture without tracks (rawLevelApplies): a look that doses its light by its
   * colours (it paints the fixture or writes a raw colour) has each colour dosed by its own level and leaves the dimmer
   * as it is — the dimmer is shared by every look, it cannot carry one look's level; a channel fader linked to the group
   * already gives that look 1 on the channel it holds. A look lighting it by its raw dimmer only, or a lamp (its dimmer is
   * its painted level), has its dimmer dosed.
   */
  const byColour = new Map(layers.map((l) => [l, (l.colors?.size ?? 0) > 0 || [...l.raw.keys()].some((o) => writesColour(l, o))]));
  const bodyLevel = (l: TrackLayer): number | undefined => {
    const body = [...(l.colors ?? [])].filter(([h]) => !r.accent.has(h));
    if (!body.length) return undefined;
    const c = body.find(([h]) => h === -1)?.[1] ?? body[0]![1];
    return levelOf(c);
  };
  /** A layer's value on a channel at full, or undefined when it carries nothing there. */
  const valueOf = (l: TrackLayer, o: number): number | undefined => {
    const scale = dimmerScale.get(l);
    const raw = scale !== undefined && dimmers.includes(o) && l.raw.has(o) ? l.raw.get(o)! * scale : l.raw.get(o);
    if (dimmers.includes(o)) {
      // the show holds a colour fixture's dimmer at full (« scènes sans intensité »): the layer lighting it brings it
      // up; a lamp's dimmer is its painted level
      let v = raw;
      if (v === undefined && l.off && l.weight >= 1) v = 0; // turned off: the look's dimmer is 0 once it is at full weight, before as any black of a look
      if (v === undefined && lit(l)) {
        const body = r.levelDimmer ? bodyLevel(l) : 1;
        if (body !== undefined) v = body * 255;
      }
      if (v === undefined) return undefined;
      return r.levelDimmer || !byColour.get(l) ? v * levelAt(l, o) : v;
    }
    const colour = colourOf.get(o);
    if (colour) {
      let v = raw;
      if (v === undefined) {
        const c = l.colors?.get(colour.head) ?? (r.accent.has(colour.head) && !r.follow ? undefined : wholeColorAt(l.colors?.get(-1), colour.head));
        if (c) v = (c[colour.comp] ?? 0) * (r.colourCeil.get(o) ?? 255); // painted: never past the ceiling, whatever the layer's level
      }
      return v === undefined ? undefined : v * levelAt(l, o);
    }
    if (functionOffsets.has(o) && raw !== undefined && !aboveCeiling(r.colourCeil, o, raw)) return undefined;
    return raw;
  };
  const offsets = new Set<number>([...dimmers, ...colourOf.keys()]);
  for (const l of layers) for (const o of l.raw.keys()) if (own(o)) offsets.add(o);
  if (wheelOffset !== undefined) offsets.add(wheelOffset);
  const ordered = layers.map((l, order) => ({ l, order }));
  const opacityOf = (keep: (l: TrackLayer) => boolean) => overSheets(ordered.filter(({ l }) => keep(l)).map(({ l, order }) => ({ sheet: l.sheet, weight: l.weight, value: 1, order })), opts.merge, 0).opacity;
  // Lit at rest by a channel fader on a colour (`lit`), with every colour ticked: the dimmer cannot go to black under
  // that colour, so it composes from full (what no look covers stays at full) and the colours carry the fades, as
  // under a dimmer that does not fade — a painted look gives the same light either way, the fader's colour never dips.
  // A look writing machine channels only then comes in at once (no dimmer left to fade it). Not with a colour
  // that jumps: only the dimmer can fade such a fixture.
  const based = opts.lit === true && hasDimmer && !r.levelDimmer && [...colourOf.keys()].every((o) => tracks.fade.has(o));
  // the combined opacity of the layers on the fixture, machine ones included: what a colour under a fading dimmer is shared against
  const intensity = based ? 1 : opacityOf(present);
  // what the layers writing machine channels only add to it: the share of a fading dimmer they hold at full. Never on a
  // lamp (its dimmer is its painted level). In a crossfade the sheet is shared, so the dimmer does not dip between a
  // machine look and a painted one; between sheets it is (1 − the lighting layers' opacity) × the machine layers' own
  const machineFill = r.levelDimmer || based ? 0 : Math.max(0, intensity - opacityOf(lit));
  const dimmerFades = dimmers.some((d) => tracks.fade.has(d));
  // a ticked 16-bit pair (a zoom, a focus): the coarse channel glides with its fine one as one value, written by the coarse
  const glides = (o: number) => tracks.fade.has(o) && !dimmers.includes(o) && !colourOf.has(o) && o !== wheelOffset;
  const pairs = new Map([...tracks.fine].filter(([c, f]) => offsets.has(c) && glides(c) && own(f)));
  const paired = new Set(pairs.values());
  for (const o of offsets) {
    if (paired.has(o)) continue;
    const fine = pairs.get(o);
    const carried: Carried[] = ordered.flatMap(({ l, order }) => {
      const v = valueOf(l, o);
      return v === undefined ? [] : [{ sheet: l.sheet, weight: l.weight, value: v, order }];
    });
    const isDimmer = dimmers.includes(o);
    const isColour = colourOf.has(o);
    if (o === wheelOffset && !carried.length) {
      // the wheel follows T18, faded or not: never interpolated
      if (opts.wheel?.pick) out.set(o, opts.wheel.pick.value);
      continue;
    }
    const ranges = tracks.ranges?.get(o);
    const merge = isDimmer || isColour ? opts.merge : "last";
    if (!carried.length) {
      // at rest: a colour fixture's dimmer held at full (dark under black colours), a lamp's dark, a shutter open; under
      // machine layers only, a fading dimmer follows them from black (a jumping one is at full at once)
      if (isDimmer) out.set(o, r.levelDimmer ? 0 : !ranges?.length && tracks.fade.has(o) && !based && layers.some(present) ? machineFill * 255 : 255);
      else if (isColour) out.set(o, 0);
      else if (r.shutterOpen.has(o)) out.set(o, r.shutterOpen.get(o)!);
      continue;
    }
    if (!isDimmer && !isColour && (!tracks.fade.has(o) || o === wheelOffset)) {
      out.set(o, machineWinner(carried.map((c) => ({ ...c, look: ordered[c.order]!.l.look, queued: ordered[c.order]!.l.queued === true, leftFrom: ordered[c.order]!.l.leftFrom })))!.value);
      continue;
    }
    const rest = isDimmer ? (r.levelDimmer ? 0 : 255) : isColour ? 0 : (r.shutterOpen.get(o) ?? 0);
    const rawDimmers = isDimmer ? carried.filter(({ order }) => ordered[order]!.l.raw.has(o)) : [];
    let visibleOrders: Set<number> | undefined;
    if (tracks.fade.has(o) && ranges?.length) {
      const { visible, floor } = rawDimmers.length ? { visible: carried, floor: 0 } : visibleCarriers(carried, merge);
      const endpoints = visible.map(c => c.value);
      const sheets = new Set(visible.map(c => c.sheet));
      if (ordered.some(({ l }) => sheets.has(l.sheet) && present(l) && valueOf(l, o) === undefined && !droppedAt(l, o))) endpoints.push(rest);
      // Light tracks can also blend against a base. Machine tracks normalize out opacity and hold alone.
      if (!isDimmer && !isColour && carried.length === 1) endpoints.push(rest);
      if (isDimmer && machineFill > 0) endpoints.push(255);
      if ((isDimmer || (isColour && (!hasDimmer || !dimmerFades || based || ordered.some(({l}) => present(l) && valueOf(l, o) === undefined)))) && overSheets(carried, merge, 0).opacity < 1) endpoints.push(isDimmer && based ? 255 : 0);
      const lo = Math.round(Math.max(floor, Math.min(...endpoints)));
      const hi = Math.round(Math.max(...endpoints));
      if (ranges.some(range => lo <= range.max && hi >= range.min)) visibleOrders = new Set(visible.map(c => c.order));
    }
    const jumps = !tracks.fade.has(o) || visibleOrders !== undefined;
    if (rawDimmers.length && !jumps) {
      // A painted layer sharing a sheet with a raw writer already receives the uncovered share
      // when the raw dimmer is laid over it. Remove that share from its own weight.
      const rawWeight = new Map<string, number>();
      for (const c of rawDimmers) rawWeight.set(c.sheet, (rawWeight.get(c.sheet) ?? 0) + c.weight);
      const painted = carried.flatMap((c) => {
        if (ordered[c.order]!.l.raw.has(o)) return [];
        const clear = 1 - (rawWeight.get(c.sheet) ?? 0);
        return clear > 0 ? [{ ...c, weight: Math.min(1, c.weight / clear) }] : [];
      });
      const held = overSheets(painted, merge, based ? 255 : 0).value + machineFill * 255;
      out.set(o, overSheets(rawDimmers, "highest", held).value);
      continue;
    }
    if (jumps) {
      // in the sheets carrying the channel, a layer lighting the fixture without it counts at the channel's rest value:
      // a crossfade from a look writing a mode channel to one that does not switches it back at mid-fade too
      // Last-wins dominance needs the outgoing layer's weight even if an intervening sheet hides its
      // value. dominantLayer selects that intervening sheet until the incoming layer wins.
      const eligibleOrders = merge === "highest" ? visibleOrders : undefined;
      const sheets = new Set(carried.filter(c => !eligibleOrders || eligibleOrders.has(c.order)).map(c => c.sheet));
      // one entry per look: a look started again while it left lies at two ranks (show/runtime.ts), and it is the whole of
      // its weight that makes it the heaviest — weighed layer by layer, the look it releases would take the channel for a moment
      const whole = new Map<string, Carried>();
      // a look staying dark without a colour that writes this dimmer, once coloured (darkAloneLayers kept its write):
      // its level is the fixture's, even on a dimmer that jumps — the colour look brings it up, never its own level
      const darkDimmer = isDimmer && ordered.some(({ l }) => l.darkAlone === true && l.raw.has(o));
      for (const { l, order } of ordered) {
        if (droppedAt(l, o)) continue;
        if (darkDimmer && !l.raw.has(o)) continue;
        const ownValue = valueOf(l, o);
        if (ownValue !== undefined && eligibleOrders && !eligibleOrders.has(order)) continue;
        const v = ownValue ?? (sheets.has(l.sheet) && present(l) ? rest : undefined);
        if (v === undefined) continue;
        // its layers come in paint order: the later one says where the look lies now
        whole.set(l.look, { sheet: l.sheet, weight: (whole.get(l.look)?.weight ?? 0) + Math.max(0, l.weight), value: v, order });
      }
      const winner = dominantLayer([...whole.values()], merge, merge === "highest" && (isDimmer || isColour) ? "value" : "later")!;
      out.set(o, winner.value);
      if (fine !== undefined) {
        const raw = ordered[winner.order]!.l.raw;
        out.set(fine, raw.has(o) ? raw.get(fine) ?? 0 : 0);
      }
      continue;
    }
    if (fine !== undefined) {
      // a layer writing only the fine byte of the pair carries nothing here: the coarse byte says where the value is
      const wide: Carried[] = ordered.flatMap(({ l, order }) => {
        const v = l.raw.get(o);
        return v === undefined || droppedAt(l, o) ? [] : [{ sheet: l.sheet, weight: l.weight, value: v * 256 + (l.raw.get(fine) ?? 0), order }];
      });
      const glide = overSheets(wide, "last", 0);
      if (glide.opacity > 0) {
        const v16 = Math.max(0, Math.min(65535, Math.round(glide.value / glide.opacity)));
        out.set(o, v16 >> 8);
        out.set(fine, v16 & 255);
      } else if (r.shutterOpen.has(o)) out.set(o, r.shutterOpen.get(o)!);
      continue;
    }
    const { value, opacity } = overSheets(carried, merge, isDimmer && based ? 255 : 0);
    if (isDimmer) out.set(o, value + machineFill * 255);
    else if (isColour) out.set(o, hasDimmer && dimmerFades ? (intensity > 0 ? Math.min(255, value / intensity) : 0) : value);
    else if (opacity > 0) out.set(o, value / opacity);
    else if (r.shutterOpen.has(o)) out.set(o, r.shutterOpen.get(o)!);
  }
  // then the fixture's intensity (grand master, DCAs) and « au noir », as toDmx does on the other fixtures
  const dim = opts.wheel?.dim ?? 1;
  for (const d of dimmers) out.set(d, (out.get(d) ?? 0) * opts.intensity * dim);
  if (!hasDimmer) for (const o of colourOf.keys()) out.set(o, (out.get(o) ?? 0) * opts.intensity);
  // a colour never passes the ceiling of its channel (its painted part: a function is no colour here)
  for (const [o, v] of out) out.set(o, Math.max(0, Math.min(colourOf.has(o) ? (r.colourCeil.get(o) ?? 255) : 255, v)));
  return out;
}
