/**
 * The manual colour layer of the runtime (T41, docs/specs/presets-songs-notes.md, « Appliquer une couleur »): the
 * colours applied by hand, one per fixture, above the looks until released, the Panic or a new look on them. The
 * fades themselves are pure (show/manual-colour.ts); this keeps the entries and lays them over a composed frame.
 */
import type { AttributeFrame, ResolvedFixture, Venue } from "../venue/venue.js";
import { AUTO_WHITE, mapRgbwWhole, wholeColorAt, type Color, type LooksMerge } from "../venue/frame-merge.js";
import { hasRgbw } from "../venue/heads.js";
import { composeTracks, type TrackLayer } from "../venue/tracks.js";
import { gone, hueUnderManual, MANUAL_COLOUR_FADE_MS, manualColourOf, nextManual, settled, underManual, type ManualColour } from "./manual-colour.js";
import type { Look } from "./model.js";

/** What the colour layer reads of the show runtime. */
export interface ColourHost {
  /** The runtime clock. */
  now(): number;
  /** The cells of a canvas and the patch: which fixtures a look paints, which fixtures exist. */
  readonly venue: Pick<Venue, "cellTargets" | "fixtures" | "resolve">;
  /** The fixtures a look leaves out (the groups whose presets exclude it). */
  excludedFrom(look: Look): ReadonlySet<string>;
  /** The looks playing, then those still fading out on exit. */
  lightingLooks(): Iterable<Look>;
}

interface HeldColour {
  fade: ManualColour;
  /** The brightness measure chosen on each RGBW head, kept through the fade back to the looks. */
  visualByHead: Map<number, boolean>;
}

export class ColourLayer {
  /** Colours applied by hand (show/manual-colour.ts): above the looks, one per fixture, until released. */
  private readonly manualColours = new Map<string, HeldColour>();

  constructor(private readonly host: ColourHost) {}

  /** The same layer with no colour applied by hand: a look sampled alone (ShowRuntime.sampleLook). */
  blank(): ColourLayer {
    return new ColourLayer(this.host);
  }

  /** A launch checked in memory can give the child's fixtures back to it, without releasing a real override. */
  fork(): ColourLayer {
    const next = new ColourLayer(this.host);
    for (const [id, held] of this.manualColours) next.manualColours.set(id, { fade: held.fade, visualByHead: new Map(held.visualByHead) });
    return next;
  }

  /**
   * Applies a colour by hand to fixtures (the manual colour layer): it replaces the colour the looks paint there, at
   * the brightness they paint it, fading from what showed (`fadeMs`) — until `release`, the Panic or a new look on
   * them. `hex` null releases. Returns the fixtures it changed.
   */
  set(fixtures: readonly string[], hex: string | null, fadeMs: number = MANUAL_COLOUR_FADE_MS): string[] {
    const now = this.host.now();
    const to = hex === null ? null : manualColourOf(hex);
    const done: string[] = [];
    for (const f of fixtures) {
      const held = this.manualColours.get(f);
      const prev = held?.fade;
      if (hex === null && !prev) continue;
      if (prev && prev.hex === hex && settled(prev, now)) {
        done.push(f);
        continue;
      }
      const fade = nextManual(prev, to, hex, now, fadeMs);
      if (held && (!to || prev?.to)) held.fade = fade;
      else this.manualColours.set(f, { fade, visualByHead: new Map() });
      done.push(f);
    }
    return done;
  }

  /** Gives the looks their colour back on these fixtures (every fixture holding one when none is given), fading. */
  release(fixtures?: Iterable<string>, fadeMs: number = MANUAL_COLOUR_FADE_MS): string[] {
    const ids = fixtures ? [...fixtures].filter((f) => this.manualColours.get(f)?.fade.to) : [...this.manualColours].filter(([, m]) => m.fade.to).map(([f]) => f);
    return this.set(ids, null, fadeMs);
  }

  /** A look launched (or launched again) takes back the fixtures it paints (decisions C2, T41): their colour fades back to the looks. */
  releaseUnder(look: Look): string[] {
    return this.release(this.fixturesPainted(look));
  }

  /** Drops every manual colour at once (the Panic: safety first, no fade). */
  clear(): string[] {
    const ids = [...this.manualColours].filter(([, m]) => m.fade.to).map(([f]) => f);
    this.manualColours.clear();
    return ids;
  }

  /** Forgets every entry, fading or not (another show opens). */
  reset(): void {
    this.manualColours.clear();
  }

  /** Drops the entries whose fade back to the looks is over: on a real frame only (strictBounds samples ahead, I1). */
  prune(now: number): void {
    for (const [f, m] of this.manualColours) if (gone(m.fade, now)) this.manualColours.delete(f);
  }

  /**
   * Whether a look playing (or still fading out) paints a fixture (review 2, I-2): a colour applied by hand shows only
   * where a look lights it (decision C1). Read from the looks themselves, not from one frame's level: a chase or a
   * flash dark at that instant still lights the fixture.
   */
  paintedByLooks(fixture: string): boolean {
    return [...this.host.lightingLooks()].some((l) => this.fixturesPainted(l).has(fixture));
  }

  /** The colour a fixture holds by hand (`#rrggbb`), if any (a release fading out holds none). */
  colourOf(fixture: string): string | undefined {
    return this.manualColours.get(fixture)?.fade.hex ?? undefined;
  }

  /** The colours held by hand now, by fixture: a release fading out holds none. */
  held(): Record<string, string> {
    return Object.fromEntries([...this.manualColours].flatMap(([f, m]) => (m.fade.hex ? [[f, m.fade.hex] as const] : [])));
  }

  /** Puts colours held by hand back (panic.undo), at once (review 2 m1: the undo puts back what showed, without a fade). */
  restore(colours: Record<string, string>): string[] {
    const done: string[] = [];
    const known = new Set(this.host.venue.fixtures.list().map((f) => f.id));
    for (const [f, hex] of Object.entries(colours)) if (known.has(f)) done.push(...this.set([f], hex, 0));
    return done;
  }

  /** The manual colours over what the looks paint on this frame: their colours, their wheels' hues, their tracks' layers. */
  apply(frame: AttributeFrame, now: number, merge: LooksMerge, remember: boolean): void {
    for (const [f, held] of this.manualColours) {
      const fixture = this.host.venue.resolve(f);
      const rgbw = new Set<number>();
      if (!("error" in fixture)) for (const [head, components] of fixture.heads) if (hasRgbw(components)) rgbw.add(head);
      // Speculative strictBounds frames may read settled choices but may not establish a gesture's choices.
      const choices = remember ? held.visualByHead : new Map(held.visualByHead);
      const colors = frame.colors.get(f);
      if (colors) frame.colors.set(f, this.paintHeads(colors, fixture, rgbw, held.fade, choices, now));
      const by = frame.paintedBy.get(f);
      // The wheel's slot follows the hue, never a mix of two (it switches at mid-fade).
      if (by) {
        const paint = (lookColors: ReadonlyMap<number, Color>, at = underManual) => new Map([...lookColors].map(([h, c]) => [h, at(held.fade, c, now)]));
        frame.paintedBy.set(f, by.map((p) => ({ ...p, heads: paint(p.heads), hues: paint(p.hues ?? p.heads, hueUnderManual) })));
      }
      const layers = frame.tracks.get(f);
      if (layers && !("error" in fixture)) {
        this.chooseTrackBrightness(fixture, layers, rgbw, choices, { merge, intensity: 1, lit: frame.lit.has(f) });
        for (const layer of layers) if (layer.colors) layer.colors = this.paintHeads(layer.colors, fixture, rgbw, held.fade, choices, now);
      }
    }
  }

  private paintHeads(
    colors: ReadonlyMap<number, Color>,
    fixture: ResolvedFixture | { error: string },
    rgbw: ReadonlySet<number>,
    fade: ManualColour,
    choices: Map<number, boolean>,
    now: number,
  ): Map<number, Color> {
    const out = new Map<number, Color>();
    for (const [head, color] of colors) if (!rgbw.has(head)) out.set(head, underManual(fade, color, now, false));
    if ("error" in fixture) return out;
    // A different look may change how the sheet addresses a head. Use its physical index for both wildcard and explicit paint.
    for (const head of rgbw) {
      const color = colourOnHead(colors, fixture, head);
      if (!color) continue;
      const previous = choices.get(head);
      const visual = previous ?? Boolean(color[AUTO_WHITE]);
      if (previous === undefined) choices.set(head, visual);
      out.set(head, underManual(fade, color, now, visual));
    }
    return out;
  }

  private chooseTrackBrightness(
    fixture: ResolvedFixture,
    layers: readonly TrackLayer[],
    rgbw: ReadonlySet<number>,
    choices: Map<number, boolean>,
    opts: Parameters<typeof composeTracks>[3],
  ): void {
    if (!fixture.tracks) return;
    const pending = [...rgbw].filter((head) => !choices.has(head) && layers.some((l) => colourOnHead(l.colors, fixture, head)));
    if (!pending.length) return;

    // A track may be covered or at zero weight. Compare the composed layers with their opted-in emitters
    // removed to identify auto-white light still contributing to the visible outputs.
    let removed = false;
    const withoutAuto = (color: Color): Color => {
      const emitters = color[AUTO_WHITE];
      if (!emitters) return color;
      removed = true;
      if (emitters === true) return {};
      const result = { ...color };
      for (const component of emitters) delete result[component];
      return result;
    };
    const legacy = layers.map((layer) =>
      layer.colors ? { ...layer, colors: new Map([...layer.colors].map(([head, color]) => [head, mapRgbwWhole(color, withoutAuto)])) } : layer,
    );
    const before = removed ? composeTracks(fixture, fixture.tracks, layers, opts) : new Map();
    const after = removed ? composeTracks(fixture, fixture.tracks, legacy, opts) : new Map();
    for (const head of pending) {
      const components = fixture.heads.get(head);
      const visual = Object.values(components ?? {}).some((offset) => before.get(offset) !== after.get(offset));
      choices.set(head, visual);
    }
  }

  /** The fixtures a look paints: its canvas's, but those its groups exclude. */
  fixturesPainted(look: Look): Set<string> {
    const out = new Set<string>();
    if (look.technique.kind === "aucune") return out; // it only moves heads: their colour stays
    try {
      for (const cell of this.host.venue.cellTargets(look.canvas)) for (const t of cell) out.add(t.fixture);
    } catch {
      return out; // an unknown canvas paints nothing
    }
    for (const f of this.host.excludedFrom(look)) out.delete(f);
    return out;
  }
}

/** A head's colour on one sheet, applying the same wildcard rule as the DMX renderer. */
function colourOnHead(colors: ReadonlyMap<number, Color> | undefined, fixture: ResolvedFixture, head: number): Color | undefined {
  if (!colors) return undefined;
  return colors.get(head) ?? (fixture.accent.has(head) && !fixture.follow ? undefined : wholeColorAt(colors.get(-1), head));
}
