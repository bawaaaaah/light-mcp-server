/**
 * Venue (docs/specs/venue-fixtures-stage.md): fixture definitions, patch, canvases and their
 * rendering onto the venue's kit, and the attribute → DMX conversion.
 *
 * The engine never handles DMX channels: it produces an AttributeFrame (colour per cell, intensity
 * per fixture, raw values for special channels) and the venue converts it. A show written on a
 * canvas therefore plays on another venue's kit unchanged — only the canvas rendering differs.
 */
import { activeFadeRanges } from "./fade-ranges.js";
import { isDependencyEdit } from "./mode-dependencies.js";
import { FixtureOverridesSchema, mergeOverrides, modelKey, modelKeyOrUndefined, ModelOverridesSchema, type FixtureOverrides, type ModelOverrides, type TravelOverrides } from "./overrides.js";
import { travelOf } from "./travel.js";
import { statSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { FolderStore, Collection } from "../data/store.js";
import { saveGuardedOverride } from "./override-file.js";
import { answersTo, legacyNamesOf, listQxfFiles, readDefinitionText } from "./definition-files.js";
import type { Point3 } from "./target-aim.js";
import type { GoboImageKey } from "./gobo-image.js";
import { isPhysicalModeObservation, physicalMode, physicalModeSignature, nextFreeAddresses, unconfirmedModeNote, type PhysicalMode, type UnconfirmedMode } from "./physical-mode.js";
import { projectedGobo, type GoboSlots, type GoboWheel } from "./gobo-projection.js";
import type { RangeArtwork } from "./gobo-reference.js";
import { isShutterOpen } from "./qxf-capabilities.js";
import { findDefinition, findMode, parseLibraryQxf, strobeHz, type FixtureCapability, type FixtureChannel, type ColorComponent, type FixtureDefinition, type FixtureMode } from "./qxf-import.js";
import type { Position } from "../engine/move.js";
import { displayHex } from "../engine/display.js";
import { OFF } from "../engine/techniques.js";
import { aboveCeiling, colourCeiling, hasRgbw, headsOf, runsFunction } from "./heads.js";
import { aliasedDefinitions, AliasSchema, aliasTarget, type Alias } from "./aliases.js";
import { findDuplicateDefinitions, type DuplicateReport } from "./definition-duplicates.js";
import {
  beyondMessage,
  gapsByUniverse,
  gapsMessage,
  approximatePlacement,
  missingPositions,
  noPositionMessage,
  overlapMessage,
  patchBeyondUniverse,
  patchGaps,
  patchOverlaps,
  sameModelNameMessage,
  sameModelSameName,
  type PatchBeyond,
  type PatchedLook,
  type PatchedRange,
  type PatchGap,
} from "./patch-check.js";
import { boundPosition, pointing, type AimSetup } from "./aim.js";
import type { HeadFrame } from "./beam-direction.js";
import { beamDirection, isHung } from "./orientation.js";
import { landing, type Zone } from "./stage.js";
import { say } from "../../../core/lang.js";
import { slotAt, wheelFrame, wheelOf, type LookPaint, type Wheel, type WheelFrame, type WheelHeld } from "./color-wheel.js";
import { offWins, type FixturePaint } from "./frame-merge.js";
import { brighter, colourCover, darkAloneWrites, givesColour, heldUnderDimmer, machineFade, rawLevelApplies, rawOver, rawValue, rgbwWhole, wholeColorAt, type CoarseFine, type Color, type ColourGivers, type FrameColors, type LooksMerge, type RawWrite } from "./frame-merge.js";
import { composeTracks, motionOffsets, tracksOf, verbatimOffsets, type ResolvedTracks, type TrackLayer } from "./tracks.js";

/** A range of logical degrees [from, to], from ≤ to (T8 stops). */
export const DegreeRangeSchema = z
  .tuple([z.number().finite(), z.number().finite()])
  .refine(([a, b]) => a <= b, { error: () => say("butée : le début doit être au plus la fin", "stop: the start must be at most the end") });

export const PatchedFixtureSchema = z.object({
  id: z.string(),
  name: z.string(),
  manufacturer: z.string(),
  model: z.string(),
  mode: z.string(),
  /** Recorded only after the operator checks the mode on this fixture. */
  physicalModeSignature: z.string().optional(),
  universe: z.number().int().min(1),
  address: z.number().int().min(1).max(512), // 1-based DMX start address
  role: z.string().optional(),
  tags: z.array(z.string()).default([]),
  position: z.object({ x: z.number(), y: z.number(), z: z.number(), uncertainty: z.object({
    xy: z.number().finite().nonnegative(), z: z.number().finite().nonnegative(), angleDeg: z.number().finite().min(0).max(180).optional(),
  }).optional() }).optional(),
  mount: z.enum(["floor", "stand", "truss", "hung", "wall", "pillar", "ceiling"]).optional(),
  /** Zone the fixture aims at (stage model). */
  target: z.string().optional(),
  /** Moving heads: orientation and calibration (docs/specs/venue-fixtures-stage.md, « Lyres »). */
  orientation: z
    .object({
      /** Heading of the fixture's front in degrees: 0 the audience, 90 cour (house right, +X), 180 upstage, −90 jardin (orientation.ts). */
      yaw: z.number().default(0),
      /** Where the beam points at rest, from −90 (the floor) to 90 (the ceiling); 0 = level. A moving head's tells whether it hangs. */
      pitch: z.number().min(-90).max(90).optional(),
      invertPan: z.boolean().default(false),
      invertTilt: z.boolean().default(false),
      swapPanTilt: z.boolean().default(false),
      /** The body turned around its beam, in degrees: 0 a bar lies across (its first head on the left, seen from where it points), 90 it stands, its first head at the bottom. */
      roll: z.number().min(-180).max(180).optional(),
      /** Calibration offsets in degrees. */
      panOffset: z.number().default(0),
      tiltOffset: z.number().default(0),
      /**
       * Useful stops (T8): per axis the range it may point in, in logical degrees (0 = the centre of the travel, before
       * the offsets; aim.ts `AimLimits`). Aiming beyond them is out of reach, the output is bounded to them. Absent:
       * the whole travel.
       */
      limits: z.object({ pan: DegreeRangeSchema.optional(), tilt: DegreeRangeSchema.optional() }).optional(),
    })
    .optional(),
  notes: z.string().optional(),
  /** A colour to tell the fixture at a glance (patch, stage, channel trees); never sent to it. */
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  /** This fixture's own corrections of its definition, over its model's (venue/overrides.ts). */
  overrides: FixtureOverridesSchema.optional(),
});
export const FixtureEditSchema = PatchedFixtureSchema.omit({ physicalModeSignature: true });
export type PatchedFixture = z.infer<typeof PatchedFixtureSchema>;

/** One canvas cell's target: a fixture head (or the whole fixture when it has no heads). */
export const CellTargetSchema = z.object({ fixture: z.string(), head: z.number().int().min(-1).default(-1) });

export const CanvasSchema = z.object({
  id: z.string(),
  name: z.string(),
  topology: z.enum(["line", "line-mirror", "ring", "grid", "free"]).default("line"),
  cells: z.number().int().min(1).max(4096),
  /** Grid only. */
  columns: z.number().int().min(1).optional(),
  /** Rendering on this venue's kit: cell index → targets (a cell can drive several heads). */
  render: z.array(z.object({ from: z.number().int().min(0), to: z.number().int().min(0), targets: z.array(CellTargetSchema) })).default([]),
  notes: z.string().optional(),
});
export type Canvas = z.infer<typeof CanvasSchema>;

export interface AttributeFrame {
  /** fixtureId → head (-1 = whole fixture) → colour */
  colors: FrameColors;
  /** fixtureId → intensity 0..1 (from groups/masters; default 1) */
  intensity: Map<string, number>;
  /** fixtureId → channel offset (0-based in the mode) → every look's write there, with its fade weight */
  raw: Map<string, Map<number, RawWrite[]>>;
  /** fixtureId → look id → fade weight of each look painting it: colours that dose themselves (toDmx, the machine fade). */
  painted: Map<string, Map<string, number>>;
  /** fixtureId → the looks painting it, in the order their colours are laid, each with its sheet and what it paints there: a colour wheel follows one look, never a mix (color-wheel.ts). */
  paintedBy: Map<string, LookPaint[]>;
  /** fixtureId → logical pan/tilt (0..1, 0.5 = centre); moving heads not listed rest at the centre. */
  positions: Map<string, Position>;
  /** fixtureId → the looks on a fixture whose tracks are enabled (T5), as layers in paint order (bottom → top): composed channel by channel (tracks.ts). */
  tracks: Map<string, TrackLayer[]>;
  /** The fixtures with tracks a channel fader lights at rest (it holds one of their colours above 0): composeTracks `lit`. */
  lit: Set<string>;
  /**
   * fixtureId → the looks painting it on this frame, in the order they are laid, each with the heads it paints and
   * whether it turns the fixture off (look.fixtureColour « off »): the black of such a look is no colour for a look
   * staying dark without one (dimmerAlone), and `offWins` reads who really wins its dimmer and shutter.
   */
  paintOrder: Map<string, FixturePaint[]>;
  /** The fixtures whose black of a look turning them off wins every head on this frame (offWins), set by venue.toDmx. */
  turnedOff: Set<string>;
}

/** Beam angles are known from the patch even when the head has not yet been placed on the plan. */
export function headFrameOf(r: ResolvedFixture): HeadFrame {
  const o = r.patch.orientation;
  return { hung: isHung(r.patch), yaw: o?.yaw ?? 0, panMax: r.panMax, tiltMax: r.tiltMax, panOffset: o?.panOffset ?? 0, tiltOffset: o?.tiltOffset ?? 0 };
}

/** A placed moving head's geometry for aiming and reading back where it points (aim.ts). */
/** Physical channel carrying a logical axis after the fixture's pan/tilt swap. */
export function positionChannel(r: ResolvedFixture, axis: keyof Position): CoarseFine | undefined {
  return r[r.patch.orientation?.swapPanTilt ? (axis === "pan" ? "tilt" : "pan") : axis];
}

export function aimSetupOf(r: ResolvedFixture): AimSetup | undefined {
  const { position, orientation } = r.patch;
  if (!position) return undefined;
  return { ...headFrameOf(r), position, ...(orientation?.limits ? { limits: orientation.limits } : {}) };
}

/** A mode's lens zoom channel (coarse), and whether a higher value opens the beam. */
function zoomOf(def: FixtureDefinition, mode: FixtureMode): { offset: number; opens: boolean } | undefined {
  const offset = mode.channels.findIndex((n) => def.channels.get(n)?.zoom && !def.channels.get(n)?.fine);
  return offset < 0 ? undefined : { offset, opens: def.channels.get(mode.channels[offset]!)!.zoom === "opens" };
}

export const emptyFrame = (): AttributeFrame => ({ colors: new Map(), intensity: new Map(), raw: new Map(), painted: new Map(), paintedBy: new Map(), positions: new Map(), tracks: new Map(), lit: new Set(), paintOrder: new Map(), turnedOff: new Set() });

export interface LiveBeam extends Point3 {
  to: Point3;
  angle?: number;
  gobo?: GoboImageKey;
  /** The endpoint of this illustrated beam is on the stage floor or a riser. */
  goboOnFloor?: true;
}

export interface ResolvedFixture {
  patch: PatchedFixture;
  def: FixtureDefinition;
  mode: FixtureMode;
  /** Head index → component → channel offset (venue/heads.ts: declared, or deduced from the channel names). Index -1 holds the components of a head-less fixture. */
  heads: Map<number, Partial<Record<ColorComponent, number>>>;
  /** Accent heads (a halo, a ring): they follow the look but are no full visible colour (not in `painted`, the preview, canvas.auto). */
  accent: ReadonlySet<number>;
  /** Colour channel offset → highest DMX value a colour may write there, for the channels capped below 255 (a colour channel cut into functions: its level range). */
  colourCeil: ReadonlyMap<number, number>;
  /** An accent head a look leaves unpainted takes the brightest of what that look paints on the full heads, and a whole-fixture colour reaches it (false: neither, it stays dark unless painted). */
  follow: boolean;
  /** Whether the heads were deduced from channel names (the definition declares none). */
  deducedHeads: boolean;
  /** Colour channels the heads leave out although their component is in one (show.lint warns). */
  escapedColours: number[];
  dimmers: number[];
  strobes: number[];
  /** Moving heads: pan/tilt channels and travel in degrees (540/270 when the definition is silent). */
  pan?: CoarseFine;
  tilt?: CoarseFine;
  panMax: number;
  tiltMax: number;
  /** Beam opening in degrees, when the definition gives it; with a zoom, its range and channel. */
  beamAngle?: number;
  beamAngleMin?: number;
  zoom?: { offset: number; opens: boolean };
  /** Colour wheel: channel offset, its coloured slots (ranges, overrides applied) and options (color-wheel.ts). */
  wheel?: Wheel;
  goboWheels?: readonly GoboWheel[];
  /** Shutter channels and their « open » value, written when nothing else drives them. */
  shutterOpen: Map<number, number>;
  /** Strobe channel offset → the value that closes its shutter, when the definition names one (look.fixtureColour « off »). */
  shutterClosed: Map<number, number>;
  /**
   * No colour channel at all (lamp + wheel, plain dimmer): its colour wheel follows the painted colour. A fixture with
   * colour channels never has its wheel driven so, even when none of them is a plain intensity.
   */
  lampOnly: boolean;
  /**
   * No head takes a painted colour (no plain colour component): the painted colour's level drives the dimmer and the
   * preview, as on a lamp. True for every `lampOnly` fixture, and for one whose colour channels all run functions
   * (CMY split into functions, lasers): its dimmer is never held at full, a full white beam no look doses.
   */
  levelDimmer: boolean;
  /** Enabled fadeable tracks (T5, tracks.ts): the offsets that follow the transitions; absent, the engine as before. */
  tracks?: ResolvedTracks;
}

const levelOf = (c: Color) => Math.max(0, ...Object.values(c).map((v) => v ?? 0));

/** The slot a colour wheel holds (by fixture id, the slot's `min`), when it last changed, what was asked and the gap: kept by the runtime from frame to frame. */
export interface WheelChoice extends WheelHeld {
  asked?: string;
  gap: number;
}

/** Every head of a fixture painted black or not at all, accents included (a shutter lamp's colour: it has no colour channel). */
function paintedDark(r: ResolvedFixture, painted: ReadonlyMap<number, Color> | undefined): boolean {
  const colours = [...allHeads(r).map((h) => painted?.get(h) ?? wholeColorAt(painted?.get(-1), h)), painted?.get(-1)];
  return colours.every((c) => !c || Object.values(c).every((v) => !v));
}

/**
 * Condition (b) of « Éteint » (look.fixtureColour « off »), read after the whole composition of the fixture (painted colours,
 * halo, raw channels, wheel, fades and crossfades): no colour left on any head sharing its dimmer or shutter, accents
 * included — its colour bytes all at 0 (a function above a capped channel's ceiling is no colour), or a lamp's dimmer at 0,
 * or, on a fixture with neither, nothing painted above 0 (`dark`) — and no colour wheel slot written by another look.
 */
function composedDark(r: ResolvedFixture, read: (offset: number) => number, dark: boolean, wheelByOthers: boolean): boolean {
  if (wheelByOthers) return false;
  const colours = [...r.heads.values()].flatMap((c) => Object.values(c));
  if (colours.length) return colours.every((o) => read(o) === 0 || aboveCeiling(r.colourCeil, o, read(o)));
  if (r.dimmers.length) return r.dimmers.every((d) => read(d) === 0);
  return dark;
}

/** « Éteint » holds: every dimmer at 0, or on a fixture without one its shutter at its closed value (nothing when none is known). */
function turnOff(r: ResolvedFixture, write: (offset: number, value: number) => void): void {
  if (r.dimmers.length) for (const d of r.dimmers) write(d, 0);
  else for (const [o, v] of r.shutterClosed) write(o, v);
}

/** Every head of a fixture, accents included, or [-1] for one without heads: those sharing its dimmer and shutter. */
const allHeads = (r: ResolvedFixture): number[] => (r.heads.size ? [...r.heads.keys()] : [-1]);
/** Its accent heads (a halo) that a whole-fixture colour does not reach. */
const noFollow = (r: ResolvedFixture): Set<number> => (r.follow ? new Set() : new Set(r.accent));


/** Targets of each cell of a canvas (index → targets), from its render ranges: a range past the last cell stops there. */
export function canvasCellTargets(canvas: Pick<Canvas, "cells" | "render">): { fixture: string; head: number }[][] {
  const cells: { fixture: string; head: number }[][] = Array.from({ length: canvas.cells }, () => []);
  for (const r of canvas.render) for (let i = r.from; i <= Math.min(r.to, canvas.cells - 1); i++) cells[i]!.push(...r.targets.map((t) => ({ fixture: t.fixture, head: t.head })));
  return cells;
}

export class Venue {
  readonly definitions: FixtureDefinition[] = [];
  /** The file name of each definition, in the order of `definitions`. */
  private definitionSources: string[] = [];
  /** The full path of each definition's file, in the order of `definitions`. */
  private definitionPaths: string[] = [];
  readonly fixtures: Collection<PatchedFixture>;
  readonly canvases: Collection<Canvas>;
  /** Per-model corrections of the definitions (venue/overrides.ts), overridden by a fixture's own. */
  readonly models: Collection<ModelOverrides>;
  /** Models merged into another (venue/aliases.ts, T20b): their fixtures resolve the target's definition. */
  readonly aliases: Collection<Alias>;
  private resolved = new Map<string, ResolvedFixture | { error: string }>();
  /** Fixtures not installed for the open show (set from its settings): no DMX, no address conflicts. */
  absent: ReadonlySet<string> = new Set();
  /** Names, sizes and dates of the .qxf files last read, and the errors they gave. */
  private definitionStamp = "";
  private libraryRevision = 0;
  get definitionRevision(): number { return this.libraryRevision; }
  private definitionErrors: string[] = [];
  /** Artwork belongs to a capability; reloaded definitions release their old entries. */
  readonly rangeArtwork = new WeakMap<FixtureCapability, RangeArtwork>();
  private readonly goboSlots = new WeakMap<FixtureChannel, GoboSlots>();
  /** The names the library gave each Latin-1 definition when it read every file as UTF-8 (accents lost as U+FFFD). */
  private legacyNames = new Map<FixtureDefinition, { manufacturer: string; model: string }>();

  constructor(
    readonly store: FolderStore,
    private definitionDirs: string[],
  ) {
    this.refreshDefinitions();
    this.fixtures = store.collection("fixtures", PatchedFixtureSchema);
    this.canvases = store.collection("canvases", CanvasSchema);
    this.models = store.collection("models", ModelOverridesSchema);
    this.aliases = store.collection("aliases", AliasSchema);
    store.onChange(e => {
      if (isDependencyEdit(e)) return;
      if (isPhysicalModeObservation(e)) {
        const resolved = this.resolved.get(e.id);
        const fixture = this.fixtures.get(e.id);
        if (resolved && !("error" in resolved) && fixture) resolved.patch = fixture;
      } else this.resolved.clear();
    });
    this.migrateModelKeys();
  }

  /**
   * Re-keys the stored model overrides whose id is not what `modelKey` gives today (the key's format
   * changed: manufacturer and model normalised apart, ß/ø/æ folded). When the right key already holds a
   * record (written by the current format, or another old id re-keyed just before onto the same key), the
   * two are merged: each part the kept record has stays, the old one only adds the parts it lacks. An id
   * stays as it is when its names have no letter or digit (no key exists for it). A record that cannot be
   * re-keyed (a key too long for an id) stays under its old id and is said in the store's load errors:
   * opening the venue never fails on it.
   */
  private migrateModelKeys(): void {
    for (const m of this.models.list()) {
      const key = modelKeyOrUndefined(m.manufacturer, m.model);
      if (!key || m.id === key) continue;
      try {
        const kept = this.models.get(key);
        // the kept record wins whole (its names included: the current format wrote them), the old one adds its missing parts
        this.models.put(kept ? { ...kept, overrides: { ...m.overrides, ...kept.overrides } } : { ...m, id: key });
        this.models.delete(m.id);
      } catch (err) {
        this.store.loadErrors.push(say(`models/${m.id} : corrections du modèle non reprises (${(err as Error).message})`, `models/${m.id}: model corrections not carried over (${(err as Error).message})`));
      }
    }
  }

  /** Re-reads the venue folder and the definitions (an archive restored, a show reset), re-keying old model overrides as at opening. */
  reload(): void {
    this.store.reloadAll();
    // reloadAll cleared the load errors: the definitions' ones stand until refreshDefinitions reads them again
    this.store.loadErrors.push(...this.definitionErrors);
    this.refreshDefinitions();
    this.migrateModelKeys();
  }

  /**
   * The fixtures installed for the open show (the patch without the absent ones). Whatever reads or
   * bounds the output per fixture walks these: an absent fixture often shares its addresses with an
   * installed one, and its channel layout would misread (or clamp) that one's bytes.
   */
  installed(): PatchedFixture[] {
    return this.fixtures.list().filter((f) => !this.absent.has(f.id));
  }

  /** Points the venue at another folder (the venue of another show) and reads it. */
  retarget(root: string, backupRoot: string | undefined, definitionDirs: string[]): void {
    this.definitionDirs = definitionDirs;
    this.definitionStamp = "";
    this.definitionErrors = [];
    // store.retarget reads the folder (its load errors cleared): only the definitions and the model keys are left
    this.store.retarget(root, backupRoot);
    this.refreshDefinitions();
    this.migrateModelKeys();
  }

  /**
   * Reads the .qxf folders again when a file was added, removed or changed since the last read: a
   * definition dropped into data/fixtures/ while the server runs is used by the next import or
   * library listing, without a restart. Cheap when nothing changed (one stat per file).
   */
  refreshDefinitions(force = false): void {
    this.prepareDefinitionRefresh(force)?.();
  }

  /** Read all candidate definitions without changing the effective library. A transaction can
   * require its edited file to parse and adopt the prepared library only after its disk commit. */
  prepareDefinitionRefresh(force: boolean, required?: string): (() => void) | undefined {
    this.store.assertAvailable();
    const files = this.definitionDirs.flatMap(listQxfFiles);
    const stamp = files
      .map((f) => {
        const st = statSync(f);
        return `${f}:${st.size}:${st.mtimeMs}`;
      })
      .join("\n");
    if (!force && stamp === this.definitionStamp) return;
    const defs: FixtureDefinition[] = [];
    const sources: string[] = [];
    const paths: string[] = [];
    const legacyNames = new Map<FixtureDefinition, { manufacturer: string; model: string }>();
    const errors: string[] = [];
    const names = new Map<string, number>();
    for (const f of files) names.set(path.basename(f), (names.get(path.basename(f)) ?? 0) + 1);
    for (const f of files) {
      try {
        const read = readDefinitionText(f);
        const { def, artwork, gobos } = parseLibraryQxf(read.text); // a Latin-1 file keeps its accents
        for (const [capability, image] of artwork) this.rangeArtwork.set(capability, image);
        for (const [channel, slots] of gobos) this.goboSlots.set(channel, slots);
        defs.push(def);
        // its names as the library read them before (UTF-8, accents lost as U+FFFD): fixtures patched then still find it
        const legacy = legacyNamesOf(def, read.encoding);
        if (legacy) legacyNames.set(def, legacy);
        // two library folders may hold the same file name: then the message says the folder
        sources.push(names.get(path.basename(f))! > 1 ? `${path.basename(path.dirname(f))}/${path.basename(f)}` : path.basename(f));
        paths.push(f);
      } catch (err) {
        if (required && path.resolve(required) === path.resolve(f)) throw err;
        errors.push(`définition ${path.basename(f)} : ${(err as Error).message}`);
      }
    }
    if (required && !paths.some(file => path.resolve(file) === path.resolve(required))) throw new Error("Definition missing: " + required);
    const retainedErrors = this.store.loadErrors.filter(error => !this.definitionErrors.includes(error));
    return () => {
      this.definitionStamp = stamp;
      this.libraryRevision++;
      this.definitions.length = 0;
      for (const def of defs) this.definitions.push(def);
      this.definitionSources = sources;
      this.definitionPaths = paths;
      this.legacyNames = legacyNames;
      this.store.loadErrors.length = 0;
      for (const error of retainedErrors) this.store.loadErrors.push(error);
      for (const error of errors) this.store.loadErrors.push(error);
      this.definitionErrors = errors;
      this.resolved.clear();
    };
  }

  /** The library folders, in reading order: the venue's own first, then the shared one (decision Q1 of T20b). */
  get libraryDirs(): readonly string[] {
    return this.definitionDirs;
  }

  /** Every definition read from a file, with its full path and its name as the library lists it, in reading order. */
  libraryFiles(refresh = true): { def: FixtureDefinition; path: string; source: string }[] {
    if (refresh) this.refreshDefinitions();
    return this.definitions.map((def, i) => ({ def, path: this.definitionPaths[i]!, source: this.definitionSources[i]! }));
  }

  /** The definition a model resolves to: through the venue's aliases (T20b), then the library (the first file wins). */
  definitionFor(manufacturer: string, model: string): FixtureDefinition | undefined {
    return this.namedDefinition(aliasTarget(this.aliases, { manufacturer, model }));
  }

  private namedDefinition({ manufacturer, model }: { manufacturer: string; model: string }): FixtureDefinition | undefined {
    return findDefinition(this.definitions, manufacturer, model) ?? this.legacyDefinition(manufacturer, model);
  }

  /** Resolve the definition and mode exactly as a fixture using these names in the patch would. */
  definitionModeFor(names: { manufacturer: string; model: string; mode: string }): { to: ReturnType<typeof aliasTarget>; def: FixtureDefinition | undefined; mode: FixtureMode | undefined } {
    const to = aliasTarget(this.aliases, names);
    const def = this.namedDefinition(to);
    return { to, def, mode: def && findMode(def, to.mode ?? names.mode) };
  }

  /**
   * A Latin-1 definition patched under the names the library gave it before it read Latin-1 (accents lost as U+FFFD,
   * « �clairage »): those fixtures keep resolving it (T20b review 3), and keep their model's corrections stored then.
   */
  private legacyDefinition(manufacturer: string, model: string): FixtureDefinition | undefined {
    for (const [def, legacy] of this.legacyNames) if (answersTo(def, { manufacturer, model }, legacy) === "legacy") return def;
    return undefined;
  }

  /**
   * The library as code that looks definitions up by name in a list sees it (the QLC+ import): the aliased models first,
   * each one a view of its target under its own names (venue/aliases.ts), then the definitions read from files.
   */
  definitionsThroughAliases(): FixtureDefinition[] {
    this.refreshDefinitions();
    return aliasedDefinitions(this.definitions, this.aliases.list(), (m, n) => findDefinition(this.definitions, m, n));
  }

  /** The library file of a model by its own names, aliases ignored (the library's own operations: add, delete, merge). */
  libraryFileFor(manufacturer: string, model: string): { def: FixtureDefinition; path: string; source: string } | undefined {
    const def = findDefinition(this.definitions, manufacturer, model);
    const i = def ? this.definitions.indexOf(def) : -1;
    return def && i >= 0 ? { def, path: this.definitionPaths[i]!, source: this.definitionSources[i]! } : undefined;
  }

  /** The names a patched fixture's model resolves under: its alias' target (T20b), else its own. */
  private modelOf(patch: { manufacturer: string; model: string }): { manufacturer: string; model: string } {
    return aliasTarget(this.aliases, patch);
  }

  /** The key a fixture's model corrections are stored under (`modelKey`): its alias' target's (T20b, decision Q5), else its own. */
  modelKeyOf(patch: { manufacturer: string; model: string }): string | undefined {
    const { manufacturer, model } = this.modelOf(patch);
    return modelKeyOrUndefined(manufacturer, model);
  }

  /**
   * The library file of a model's definition, as `definitionFor` finds it (the first one wins): its full path and its
   * name as the library lists it. Undefined for a model without a file (missing, or QLC+'s built-in generic dimmer).
   */
  definitionFileFor(manufacturer: string, model: string): { def: FixtureDefinition; path: string; source: string } | undefined {
    const def = this.definitionFor(manufacturer, model);
    const i = def ? this.definitions.indexOf(def) : -1;
    return def && i >= 0 ? { def, path: this.definitionPaths[i]!, source: this.definitionSources[i]! } : undefined;
  }

  /**
   * What is wrong with a channel given by fixture + offset (raw channels of faders and looks):
   * unpatched fixture, or a channel beyond its mode. Without a definition the count is unknown: fine.
   */
  channelProblem(c: { fixture: string; offset: number }): string | undefined {
    if (!this.fixtures.get(c.fixture)) return say(`projecteur inconnu ${c.fixture}`, `unknown fixture ${c.fixture}`);
    const r = this.resolve(c.fixture);
    if (!("error" in r) && c.offset >= r.mode.channels.length) return say(`${c.fixture} n'a que ${r.mode.channels.length} canaux (canal ${c.offset + 1} demandé)`, `${c.fixture} has only ${r.mode.channels.length} channels (channel ${c.offset + 1} asked)`);
    return undefined;
  }

  /** A normal patch edit may carry forward only the observation of the same effective mode. */
  prepareFixtureEdit(after: z.infer<typeof FixtureEditSchema>, before = this.fixtures.get(after.id)): PatchedFixture {
    if (!before?.physicalModeSignature) return after;
    const current = this.definitionModeFor(before);
    const next = this.definitionModeFor(after);
    if (!current.def || !current.mode || current.def !== next.def || current.mode !== next.mode) return after;
    const signature = physicalModeSignature(path.basename(this.store.root), after.id, current.def, current.mode);
    return signature === before.physicalModeSignature ? { ...after, physicalModeSignature: signature } : after;
  }

  physicalModes(ranges = this.patchRanges(true)): Map<string, PhysicalMode> {
    const free = nextFreeAddresses(ranges);
    const venue = path.basename(this.store.root);
    return new Map(this.fixtures.list().map(f => [f.id, physicalMode(venue, f, this.resolve(f.id), free.get(f.id) ?? null)]));
  }

  /** Each patched fixture's DMX footprint (one channel, said unknown, when its definition is missing); the absent ones too on demand. */
  patchRanges(withAbsent = false): PatchedRange[] {
    return (withAbsent ? this.fixtures.list() : this.installed()).map((f) => {
      const r = this.resolve(f.id);
      return { id: f.id, name: f.name, universe: f.universe, address: f.address, channels: "error" in r ? 1 : r.mode.channels.length, kind: `${f.manufacturer}|${f.model}|${f.mode}`, ...("error" in r ? { unknown: true as const } : {}) };
    });
  }

  /** Channels shared by two fixtures (twins on one address aside), each said as people read it. */
  patchProblems(onlyFor?: string): { a: string; b: string; universe: number; from: number; to: number; message: string }[] {
    const name = (id: string) => this.fixtures.get(id)?.name ?? id;
    return patchOverlaps(this.patchRanges())
      .filter((o) => !onlyFor || o.a === onlyFor || o.b === onlyFor)
      .map((o) => ({ ...o, message: overlapMessage(o, name) }));
  }

  /** The corrections that apply to a fixture: its model's (collection « models »), each part replaced by the fixture's own. */
  overridesOf(patch: PatchedFixture): FixtureOverrides {
    return mergeOverrides(this.modelRecord(patch)?.overrides, patch.overrides);
  }

  /** The travel correction of a fixture's model (T8), apart from its own: a model's applies to modes without their own travel only. */
  modelTravelOf(patch: PatchedFixture): TravelOverrides | undefined {
    return this.modelRecord(patch)?.overrides.travel;
  }

  /**
   * A fixture's model corrections: under its model's key (through an alias), else — a Latin-1 definition patched under
   * its old misread names, or the other way round — under the definition's proper names (T20b review 3).
   */
  modelRecord(patch: { manufacturer: string; model: string }): ModelOverrides | undefined {
    const names = this.modelOf(patch);
    const key = modelKeyOrUndefined(names.manufacturer, names.model);
    const own = key ? this.models.get(key) : undefined;
    if (own) return own;
    const def = this.definitionFor(patch.manufacturer, patch.model);
    const legacy = def ? this.legacyNames.get(def) : undefined;
    if (!def || !legacy) return undefined;
    for (const n of [def, legacy]) {
      const k = modelKeyOrUndefined(n.manufacturer, n.model);
      const found = k && k !== key ? this.models.get(k) : undefined;
      if (found) return found;
    }
    return undefined;
  }

  /**
   * Writes one part of the overrides (venue/overrides.ts) of a fixture (`scope` fixture) or of its model (`model`), or
   * removes it with `undefined`; the other parts stay as they are. An empty fixture part leaves no `overrides`, an empty
   * model is deleted. The model keeps the names it was stored under; a model named without a letter or digit is refused
   * (modelKey): its fixtures are set one by one.
   */
  putOverridePart<K extends keyof FixtureOverrides>(fixtureId: string, scope: "model" | "fixture", part: K, value: FixtureOverrides[K] | undefined, guarded = false): void {
    const f = this.fixtures.get(fixtureId);
    if (!f) throw new Error(say(`fixture inconnue : ${fixtureId}`, `unknown fixture: ${fixtureId}`));
    const withPart = (current: FixtureOverrides | undefined): FixtureOverrides => {
      const rest: FixtureOverrides = { ...current };
      delete rest[part];
      return value === undefined ? rest : { ...rest, [part]: value };
    };
    if (scope === "fixture") {
      const own = withPart(f.overrides);
      const { overrides: _o, ...bare } = f;
      const fixture = Object.keys(own).length ? { ...bare, overrides: own } : bare;
      if (guarded) saveGuardedOverride(this.store, this.fixtures, f, fixture, part);
      else this.fixtures.put(fixture);
      return;
    }
    // an aliased model's corrections are its target's (T20b, decision Q5)
    const names = this.modelOf(f);
    const key = modelKey(names.manufacturer, names.model);
    // A diagnostic edit must never shadow effective corrections stored under a legacy spelling.
    const m = (part === "dependencies" || part === "fadeRanges") ? this.modelRecord(f) : this.models.get(key);
    const id = m?.id ?? key;
    const overrides = withPart(m?.overrides);
    const next = Object.keys(overrides).length ? { id, manufacturer: m?.manufacturer ?? names.manufacturer, model: m?.model ?? names.model, overrides } : undefined;
    if (guarded) saveGuardedOverride(this.store, this.models, m, next, part);
    else if (next) this.models.put(next);
    else this.models.delete(id);
  }

  /** Fixtures ending past channel 512 (their last channels are dropped), said as people read it. */
  patchBeyond(onlyFor?: string): (PatchBeyond & { message: string })[] {
    const name = (id: string) => this.fixtures.get(id)?.name ?? id;
    return patchBeyondUniverse(this.patchRanges())
      .filter((b) => !onlyFor || b.id === onlyFor)
      .map((b) => ({ ...b, message: beyondMessage(b, name) }));
  }

  /**
   * The patch's information notes (docs/specs/venue-fixtures-stage.md, « Patch »): unused gaps
   * between fixtures, one line per universe (an absent fixture keeps its place), fixtures of one
   * model sharing a name, moving heads or placed fixtures without a stage position (installed
   * fixtures only, as the overlap check).
   */
  patchNotes(): {
    unconfirmedModes: UnconfirmedMode[];
    gaps: { universe: number; gaps: PatchGap[]; message: string }[];
    sameNames: { model: string; name: string; ids: string[]; message: string }[];
    approximate?: ReturnType<typeof approximatePlacement>;
    noPosition: { id: string; moving: boolean; message: string }[];
  } {
    const name = (id: string) => this.fixtures.get(id)?.name ?? id;
    const ranges = this.patchRanges(true);
    const modes = this.physicalModes(ranges);
    const installed = this.installed();
    const looks: PatchedLook[] = installed.map((f) => {
      const r = this.resolve(f.id);
      return { id: f.id, name: f.name, model: `${f.manufacturer} ${f.model}`, moving: !("error" in r) && Boolean(r.pan || r.tilt), hasPosition: Boolean(f.position), placed: Boolean(f.mount || f.target) };
    });
    const approximate = looks.flatMap(f => f.moving ? approximatePlacement(f.id, f.name, this.fixtures.get(f.id)?.position?.uncertainty) : []);
    return {
      ...(approximate.length ? { approximate } : {}),
      unconfirmedModes: installed.flatMap(f => unconfirmedModeNote(f, modes.get(f.id)!)),
      gaps: gapsByUniverse(patchGaps(ranges)).map((gaps) => ({ universe: gaps[0]!.universe, gaps, message: gapsMessage(gaps, name) })),
      sameNames: sameModelSameName(looks).map((s) => ({ ...s, message: sameModelNameMessage(s) })),
      noPosition: missingPositions(looks).map((p) => ({ ...p, message: noPositionMessage(p, name) })),
    };
  }

  /**
   * Whether colours on these heads of a fixture light it (frame.painted): any but its accent heads (a halo alone
   * is no full colour of the fixture). A fixture that does not resolve is lit by whatever paints it.
   */
  lightsBody(fixtureId: string, heads: Iterable<number>): boolean {
    const r = this.resolve(fixtureId);
    if ("error" in r) return true;
    for (const h of heads) if (!r.accent.has(h)) return true;
    return false;
  }

  /**
   * What a raw write of `value` on a channel of a fixture is to its light (look.fixtureColour): a dimmer, a colour (a
   * head's level, the colour wheel) or neither — a function above a capped colour channel's ceiling is a machine write.
   */
  lightChannel(fixtureId: string, offset: number, value: number): "dimmer" | "colour" | undefined {
    const r = this.resolve(fixtureId);
    if ("error" in r) return undefined;
    if (r.dimmers.includes(offset)) return "dimmer";
    if (r.wheel?.offset === offset) return "colour";
    for (const comps of r.heads.values()) if (Object.values(comps).includes(offset)) return aboveCeiling(r.colourCeil, offset, value) ? undefined : "colour";
    return undefined;
  }

  /**
   * Whether « Éteint » can turn a fixture off (look.fixtureColour): by a dimmer, by its colours at 0, or by a shutter whose
   * definition names a closed value. A lamp with neither cannot (the look editor says so).
   */
  turnsOff(r: ResolvedFixture): boolean {
    return r.dimmers.length > 0 || [...r.heads.values()].some((c) => Object.keys(c).length > 0) || r.shutterClosed.size > 0;
  }

  /** Whether a fixture is a lamp whose colour wheel answers painted colours (no colour mixing, a wheel with a slot at least). */
  hasWheel(fixtureId: string): boolean {
    const r = this.resolve(fixtureId);
    return !("error" in r) && r.lampOnly && Boolean(r.wheel?.slots.length);
  }

  /**
   * One look's sheet with its accent heads (a halo) painted as that look shows them (docs/specs/venue-fixtures-
   * stage.md, « Têtes et zones »), in place: a whole-fixture colour (-1) is spelt out on each head, the accent
   * included unless `follow` is false; an accent the look leaves unpainted takes, per component, the brightest of the
   * full heads it paints (unless `follow` is false). Done per look, before looks are merged or weighted, so that
   * crossfades, exits and `looksMerge` treat the halo like any other head.
   */
  followAccents(colors: FrameColors): void {
    for (const [fixture, sheet] of colors) {
      const r = this.resolve(fixture);
      if ("error" in r || !r.accent.size) continue;
      const whole = sheet.get(-1);
      if (whole) {
        sheet.delete(-1);
        for (const h of r.heads.keys()) if (!sheet.has(h) && (!r.accent.has(h) || r.follow)) sheet.set(h, whole);
      }
      if (!r.follow) continue;
      let full: Color | undefined;
      for (const [h, c] of sheet) if (!r.accent.has(h)) full = full ? brighter(full, c) : c;
      if (full) for (const h of r.accent) if (!sheet.has(h)) sheet.set(h, full);
    }
  }

  /**
   * One look's sheet with these fixtures painted black on every head, in place (look.fixtureColour « off »): what its
   * technique gave them is covered, the accent heads (a halo) included even when they do not follow. Done after
   * followAccents (a fixture with an accent keeps no whole-fixture colour) and the white extraction. Black weighs as any
   * colour of the look: a lamp goes dark by its dimmer (its level), an RGB head by its colours.
   */
  paintOff(colors: FrameColors, fixtures: Iterable<string>): void {
    for (const fixture of fixtures) {
      const r = this.resolve(fixture);
      const heads = "error" in r || !r.accent.size ? [-1] : [...r.heads.keys()];
      colors.set(fixture, new Map(heads.map((h) => [h, { ...OFF }])));
    }
  }

  /** On this look's sheet, use the colours with white extracted only on heads with all four emitters. */
  useRgbwColors(colors: FrameColors, rgbw: ReadonlyMap<string, ReadonlyMap<number, Color>>): void {
    for (const [fixture, sheet] of colors) {
      const r = this.resolve(fixture);
      const converted = rgbw.get(fixture);
      if ("error" in r || !converted) continue;
      const whole = sheet.get(-1);
      const wholeRgbw = converted.get(-1);
      const eligible = new Set<number>();
      for (const [head, c] of r.heads) {
        if (hasRgbw(c)) eligible.add(head);
      }
      if (!eligible.size) continue;
      if (whole && wholeRgbw) {
        // Keep the whole-fixture target as a fallback. Its emitter mix depends on the receiving head.
        sheet.set(-1, eligible.size === r.heads.size ? wholeRgbw : rgbwWhole(whole, wholeRgbw, eligible));
      }
      for (const head of eligible) {
        const own = converted.get(head);
        if (head !== -1 && own) sheet.set(head, own);
      }
    }
  }

  /** `{ ceiling }` for a colour channel cut into functions (looks paint it up to there), `{}` for any other (commands that list channels). */
  ceilingOf(r: ResolvedFixture, offset: number): { ceiling?: number } {
    const ceiling = r.colourCeil.get(offset);
    return ceiling === undefined ? {} : { ceiling };
  }

  /** The colour head a channel of a resolved fixture belongs to, and whether it is an accent one (dmx.explain). */
  headOf(r: ResolvedFixture, offset: number): { head: number; accent: boolean } | undefined {
    for (const [head, comps] of r.heads) if (Object.values(comps).includes(offset)) return { head, accent: r.accent.has(head) };
    return undefined;
  }

  /** Duplicate definitions of the library: one model in several files, one structure under two names. */
  duplicateDefinitions(): DuplicateReport {
    return findDuplicateDefinitions(this.definitions.map((def, i) => ({ def, source: this.definitionSources[i] ?? "?" })));
  }

  /** Patched fixtures whose definition (.qxf) is not in the library: their channels are not decoded. */
  missingDefinitions(): { id: string; name: string; model: string }[] {
    return this.fixtures.list().flatMap((f) => {
      const r = this.resolve(f.id);
      return "error" in r ? [{ id: f.id, name: f.name, model: `${f.manufacturer} ${f.model} (${f.mode})` }] : [];
    });
  }

  resolve(fixtureId: string): ResolvedFixture | { error: string } {
    const cached = this.resolved.get(fixtureId);
    if (cached) return cached;
    const patch = this.fixtures.get(fixtureId);
    let result: ResolvedFixture | { error: string };
    // the result is cached: its message is worded when read, in the language of whoever reads it
    if (!patch) result = { get error() { return say(`fixture inconnue : ${fixtureId}`, `unknown fixture: ${fixtureId}`); } };
    else {
      // through the venue's aliases (T20b): the target's definition, the mode by the alias' table
      const { to, def, mode } = this.definitionModeFor(patch);
      // an alias whose target has no definition (deleted since) says where it points, in the reader's language too
      const lost = to.alias && !def ? to : undefined;
      if (!def || !mode)
        result = {
          get error() {
            const via = lost ? say(` (alias vers ${lost.manufacturer} ${lost.model} introuvable)`, ` (alias to ${lost.manufacturer} ${lost.model} not found)`) : "";
            return say(`définition manquante : ${patch.manufacturer} ${patch.model} (${patch.mode})${via}`, `missing definition: ${patch.manufacturer} ${patch.model} (${patch.mode})${via}`);
          },
        };
      else {
        const dimmers: number[] = [];
        const strobes: number[] = [];
        const goboWheels: GoboWheel[] = [];
        const shutterOpen = new Map<number, number>();
        const shutterClosed = new Map<number, number>();
        let pan: CoarseFine | undefined;
        let tilt: CoarseFine | undefined;
        let wheel: ResolvedFixture["wheel"];
        mode.channels.forEach((name, offset) => {
          const ch = def.channels.get(name);
          const slots = ch && this.goboSlots.get(ch);
          if (slots) goboWheels.push({ offset, slots });
          if (ch?.attribute === "intensity") dimmers.push(offset);
          if (ch?.attribute === "strobe") {
            strobes.push(offset);
            const open = ch.capabilities.find(isShutterOpen);
            if (open) shutterOpen.set(offset, open.min);
            const closed = ch.capabilities.find((c) => /ShutterClose/.test(c.preset ?? "") || /^(shutter )?(clos(ed|e)|blackout)$|^(closed?|blackout) shutter$|^shutter closed$/i.test(c.name.trim()));
            if (closed) shutterClosed.set(offset, closed.min);
          }
          if (ch?.attribute === "pan" || ch?.attribute === "tilt") {
            const pair = ch.attribute === "pan" ? (pan ??= { coarse: -1 }) : (tilt ??= { coarse: -1 });
            if (ch.fine) pair.fine ??= offset;
            else if (pair.coarse < 0) pair.coarse = offset;
          }
          if (ch?.attribute === "colorWheel" && !wheel) wheel = wheelOf(offset, ch.capabilities, this.overridesOf(patch).wheel);
        });
        if (pan && pan.coarse < 0) pan = undefined;
        if (tilt && tilt.coarse < 0) tilt = undefined;
        // declared heads, or deduced from the channel names (zones « Red 1… », a halo), with the corrections
        const corrected = this.overridesOf(patch).heads;
        const found = headsOf(def, mode, corrected);
        const heads = found.heads;
        // a lamp has no colour channel at all in its heads: one whose colour channels are no plain intensity (a laser, a
        // channel cut into functions) is a colour fixture no colour paints, and its wheel stays untouched
        const lampOnly = !found.mixes;
        // no head with a component to paint: the dimmer follows the painted level, as on a lamp, or nothing would dose it
        const levelDimmer = [...heads.values()].every((c) => Object.keys(c).length === 0);
        const tracks = tracksOf(def, mode, this.overridesOf(patch).tracks);
        // the real travel (T8, decision E3): the fixture's own correction first, then the mode's own travel (a model's
        // correction does not touch a mode that declares its own), then the model's correction, the definition, 540°/270°
        const { panMax, tiltMax } = travelOf(def, mode, this.modelTravelOf(patch), patch.overrides?.travel);
        const colourCeil = new Map<number, number>();
        for (const comps of heads.values()) {
          for (const off of Object.values(comps)) {
            const ceiling = colourCeiling(def.channels.get(mode.channels[off] ?? ""));
            if (ceiling !== undefined && ceiling < 255) {
              colourCeil.set(off, ceiling);
            }
          }
        }
        result = { ...(goboWheels.length && { goboWheels }), ...(tracks ? { tracks } : {}), patch, def, mode, heads, accent: found.accent, colourCeil, follow: corrected?.follow ?? true, deducedHeads: found.deduced, escapedColours: found.escaped, dimmers, strobes, pan, tilt, panMax, tiltMax, beamAngle: mode.beamAngle ?? def.beamAngle, beamAngleMin: mode.beamAngleMin ?? def.beamAngleMin, zoom: zoomOf(def, mode), wheel, shutterOpen, shutterClosed, lampOnly, levelDimmer };
        if (tracks) tracks.ranges = activeFadeRanges(result, this.modelRecord(patch)?.overrides.fadeRanges, to.mode ?? patch.mode);
      }
    }
    this.resolved.set(fixtureId, result);
    return result;
  }

  /**
   * A patched fixture's heads as a canvas sees them (venue/canvas-edit.ts): `full` get a cell of their own
   * (venue.canvas.auto), `all` adds the accent heads (a halo); undefined when it is not in the patch. A fixture
   * whose definition cannot be read says why (`error`): its heads are not known.
   */
  canvasHeads(fixtureId: string): { full: number[]; all: number[]; error?: string } | undefined {
    if (!this.fixtures.get(fixtureId)) return undefined;
    const r = this.resolve(fixtureId);
    if ("error" in r) return { full: [], all: [], error: r.error };
    const all = [...r.heads.keys()];
    return { full: all.filter((h) => !r.accent.has(h)), all };
  }

  /** Targets of each cell of a canvas (index → targets). */
  cellTargets(canvasId: string): { fixture: string; head: number }[][] {
    const canvas = this.canvases.get(canvasId);
    if (!canvas) throw new Error(say(`canevas inconnu : ${canvasId}`, `unknown canvas: ${canvasId}`));
    return canvasCellTargets(canvas);
  }

  /** Writes canvas cell colours into a frame. */
  paintCanvas(frame: AttributeFrame, canvasId: string, cellColors: (Color | null)[]): void {
    const targets = this.cellTargets(canvasId);
    cellColors.forEach((color, i) => {
      if (!color) return;
      for (const t of targets[i] ?? []) {
        let heads = frame.colors.get(t.fixture);
        if (!heads) frame.colors.set(t.fixture, (heads = new Map<number, Color>()));
        heads.set(t.head, color);
      }
    });
  }

  /**
   * Converts an attribute frame to DMX. Dimmer channels carry the intensity; fixtures without a
   * dimmer get their colours scaled instead ("scènes sans intensité": the level always comes from
   * the masters). A fixture written as a whole (head -1) paints every head.
   *
   * The looks' raw channels are emitted in the same pass (one resolve per fixture), dosed by the
   * weight of their look (docs/specs/engine-effects-timing.md, « Fondu des canaux bruts d'un look »):
   * a write on a dimmer offset takes the dimmer over (dosed once from what the show held, rawOver, never re-dosed), one on
   * a colour offset scales the same way, a machine channel (a wheel, a macro, an effect) holds
   * verbatim — a machine never fades — and its look's weight doses (machineFade) the dimmer(s)
   * of the fixture no look wrote nor painted. Offsets off the definition stay verbatim, with no fade.
   * A raw dimmer, and a raw colour of a fixture without a dimmer, are the fixture's light: the intensity
   * (grand master, DCAs) doses them like a painted one, and each write's `level` once (T35).
   */
  toDmx(frame: AttributeFrame, buffers: Uint8Array[], wheels: Map<string, WheelChoice>, at: { now: number; merge: LooksMerge }): string[] {
    const errors: string[] = [];
    for (const id of wheels.keys()) if (!this.fixtures.get(id)) wheels.delete(id); // a fixture deleted leaves no wheel held
    // The raw channels go down after every fixture's painted colours: an offset reaching past its
    // fixture onto a neighbour's addresses is not painted over by that neighbour.
    const rawPass: (() => void)[] = [];
    // « Éteint » decides last, on what the composition left (composedDark): after every fixture's raw channels
    const offPass: (() => void)[] = [];
    for (const patch of this.fixtures.list()) {
      if (this.absent.has(patch.id)) continue;
      const r = this.resolve(patch.id);
      const raws = frame.raw.get(patch.id);
      if ("error" in r) {
        // No definition: the looks' raw channels stay verbatim by address, never faded.
        const rawBuf = buffers[patch.universe - 1];
        if (rawBuf && raws)
          rawPass.push(() => {
            const i = patch.address - 1;
            for (const [offset, writes] of raws) {
              const j = i + offset;
              if (j >= 0 && j < 512) rawBuf[j] = rawValue(writes);
            }
          });
        if (frame.colors.has(patch.id)) errors.push(r.error); // raw channels need no definition: not an error
        continue;
      }
      const buf = buffers[patch.universe - 1];
      if (!buf) continue;
      const base = patch.address - 1;
      const write = (offset: number, value: number) => {
        const i = base + offset;
        if (i >= 0 && i < 512) buf[i] = Math.max(0, Math.min(255, Math.round(value)));
      };
      const intensity = frame.intensity.get(patch.id) ?? 1;
      if (r.tracks) {
        // Fadeable tracks (T5, tracks.ts): channel by channel from the looks' layers, none of the classes below. The
        // wheel still follows wheelFrame (paints saw the fixture), the position frame.positions; the looks' raw pan/tilt
        // and offsets past the mode stay verbatim, after every fixture like any raw channel (rawOf kept only those here).
        // the black of a look turning it off at full weight wins every head (offWins, from its layers in paint order)
        const layers = frame.tracks.get(patch.id) ?? [];
        const off = offWins(allHeads(r), noFollow(r), layers.map((l) => ({
          look: l.look,
          heads: [...(l.colors?.keys() ?? [])],
          turnsOff: l.off === true,
          off: l.off === true && l.weight >= 1,
          positive: [...(l.colors?.values() ?? [])].some((c) => Object.values(c).some((v) => (v ?? 0) > 0)),
        })).filter((p) => p.heads.length), at.merge);
        for (const [o, v] of r.shutterOpen) write(o, v);
        const wheel = r.lampOnly && r.wheel ? this.wheelOn(patch.id, r, r.wheel, undefined, frame, wheels, at) : undefined;
        const composed = composeTracks(r, r.tracks, layers, { merge: at.merge, intensity, lit: frame.lit.has(patch.id), ...(wheel ? { wheel } : {}) });
        for (const [o, v] of composed) write(o, v);
        if (off) {
          // (b): what is left once composed — a layer sharing the sheet of the look turning it off (a crossfade still
          // leaving) or a raw colour wheel of another layer keeps it lit
          const offSheets = new Set(layers.flatMap((l) => (l.off && l.weight >= 1 ? [l.sheet] : [])));
          const residual = layers.some((l) => !l.off && l.weight > 0 && offSheets.has(l.sheet) && [...(l.colors?.values() ?? [])].some((c) => Object.values(c).some((v) => (v ?? 0) > 0)));
          const wheelByOthers = r.wheel !== undefined && layers.some((l) => !l.off && l.weight > 0 && l.raw.has(r.wheel!.offset));
          offPass.push(() => {
            if (!composedDark(r, (o) => buf[base + o] ?? 0, !residual, wheelByOthers)) return;
            frame.turnedOff.add(patch.id);
            turnOff(r, write);
          });
        }
        if (r.pan || r.tilt) this.writePosition(r, frame.positions.get(patch.id) ?? { pan: 0.5, tilt: 0.5 }, write);
        const verbatim = verbatimOffsets(r);
        const placed = frame.positions.has(patch.id) ? motionOffsets(r) : undefined;
        if (raws)
          rawPass.push(() => {
            for (const [offset, writes] of raws) if (verbatim(offset) && !placed?.has(offset)) write(offset, rawValue(writes));
          });
        continue;
      }
      // the full heads' colour offsets class a look; an accent head's (a halo) fade by their colours but class none
      const colorOffsets = new Set<number>();
      const accentOffsets = new Set<number>();
      if (raws) for (const [h, comps] of r.heads) for (const off of Object.values(comps)) (r.accent.has(h) ? accentOffsets : colorOffsets).add(off);
      // a raw value on a capped colour channel (cut into functions) is told by its value: up to the ceiling a colour level,
      // dosed like any raw colour; above it a function, written as it is like a machine channel's
      const isFunction = (offset: number, value: number): boolean => aboveCeiling(r.colourCeil, offset, value);
      const painted = frame.colors.get(patch.id);
      let gated = raws;
      let darkAlone = false;
      for (const writes of raws?.values() ?? []) for (const x of writes) if (x.darkAlone) darkAlone = true;
      if (raws && darkAlone) {
        // a look that stays dark without a colour (look.dimmerAlone « dark »): its raw dimmer counts only once another
        // look colours the fixture — paints its body, writes one of its colours or its colour wheel (givesColour)
        const givers: ColourGivers = { body: colorOffsets, wheel: r.wheel?.offset, isFunction };
        // a look turning the fixture off paints black: no colour (look.fixtureColour « off »)
        const offLooks = new Set((frame.paintOrder.get(patch.id) ?? []).flatMap((p) => (p.turnsOff ? [p.look] : [])));
        const colouring = new Map([...(frame.painted.get(patch.id) ?? [])].filter(([look]) => !offLooks.has(look)));
        for (const [offset, writes] of raws)
          for (const x of writes) if (givesColour(givers, offset, x.value)) colouring.set(x.look, Math.max(colouring.get(x.look) ?? 0, x.weight));
        const cover = colourCover(colouring);
        gated = new Map([...raws].flatMap(([offset, writes]) => {
          const kept = r.dimmers.includes(offset) ? darkAloneWrites(writes, cover) : writes;
          return kept.length ? [[offset, kept] as const] : [];
        }));
      }
      // The looks on this fixture, each in one class (docs/specs/engine-effects-timing.md, « Fondu des
      // canaux bruts d'un look »): one that paints it or writes one of its colour offsets doses its light
      // by its colours; one that writes its dimmer but no colour doses it by that dimmer (a scene through
      // a mode channel); one that only writes machine channels (a wheel, a macro, an effect) cannot dose
      // itself, and its weight — once per look, however many channels it holds — doses the dimmer the
      // show holds (machineFade, with what doses itself by its colours). 1 without a machine look. A
      // fixture whose dimmer follows its painted level (levelDimmer) never takes it: that level carries the painting
      // looks' weights already (dosing it again would fade it twice), and unpainted it stays dark anyway.
      const byColour = new Map(frame.painted.get(patch.id) ?? []);
      const byDimmer = new Set<string>();
      const machines = new Map<string, number>();
      for (const [offset, writes] of gated ?? []) {
        for (const x of writes) {
          if (accentOffsets.has(offset) && !isFunction(offset, x.value)) continue; // an accent head's colour (a halo) neither doses the fixture nor is a machine
          if (colorOffsets.has(offset) && !isFunction(offset, x.value)) byColour.set(x.look, Math.max(byColour.get(x.look) ?? 0, x.weight));
          else if (r.dimmers.includes(offset)) byDimmer.add(x.look);
          else if (offset < r.mode.channels.length) machines.set(x.look, Math.max(machines.get(x.look) ?? 0, x.weight)); // off the definition: verbatim, no fade
        }
      }
      let machine: number | undefined;
      for (const [look, w] of machines) if (!byColour.has(look) && !byDimmer.has(look)) machine = Math.min(1, (machine ?? 0) + w);
      const selfDosed = Math.min(1, [...byColour.values()].reduce((sum, w) => sum + w, 0));
      const fade = machine === undefined || r.levelDimmer ? 1 : machineFade(machine, selfDosed);
      const hasDimmer = r.dimmers.length > 0;
      // « Éteint » (look.fixtureColour « off »): (a) its black is on top of every head sharing the dimmer or shutter (offWins);
      // (b) once every raw channel is down, nothing is left lit (composedDark, offPass). Until then it is an ordinary black.
      if (offWins(allHeads(r), noFollow(r), frame.paintOrder.get(patch.id) ?? [], at.merge)) {
        const offLooks = new Set((frame.paintOrder.get(patch.id) ?? []).flatMap((p) => (p.turnsOff ? [p.look] : [])));
        const wheelByOthers = r.wheel !== undefined && (raws?.get(r.wheel.offset) ?? []).some((x) => x.weight > 0 && !offLooks.has(x.look));
        const dark = paintedDark(r, painted);
        offPass.push(() => {
          if (!composedDark(r, (o) => buf[base + o] ?? 0, dark, wheelByOthers)) return;
          frame.turnedOff.add(patch.id);
          turnOff(r, write);
        });
      }
      for (const [o, v] of r.shutterOpen) write(o, v);
      if (r.levelDimmer) {
        // Lamp-only fixtures (and those no colour paints) are lit by what the looks paint on them, at its level (already dosed by
        // the painting looks' weights): a machine channel's weight does not reach their dimmer.
        // Its wheel follows the look whose colour wins there, never a mix of two (color-wheel.ts); « au noir »
        // (overrides) holds the dimmer at 0 while the wheel turns. `wheels` keeps the slot held (hysteresis) and
        // when it changed, `at` gives the frame's time and how the looks merge.
        // the full heads only, like displayColors: an accent head (a halo) chooses neither the level nor the slot
        const full = (heads: ReadonlyMap<number, Color>) => new Map([...heads].filter(([h]) => !r.accent.has(h)));
        const body = painted && full(painted);
        const color = body?.get(-1) ?? body?.values().next().value;
        let dim = 1;
        // the wheel of a fixture with colour channels (none of them paintable) stays with raw channels
        if (r.lampOnly && r.wheel) {
          const w = this.wheelOn(patch.id, r, r.wheel, color, frame, wheels, at);
          if (w.pick) write(r.wheel.offset, w.pick.value);
          dim = w.dim;
        }
        for (const d of r.dimmers) write(d, color ? intensity * levelOf(color) * dim * 255 : 0);
      } else for (const d of r.dimmers) write(d, intensity * fade * 255);
      const colorScale = hasDimmer ? 1 : intensity;
      if (r.pan || r.tilt) this.writePosition(r, frame.positions.get(patch.id) ?? { pan: 0.5, tilt: 0.5 }, write);
      if (painted && !r.levelDimmer) {
        // what follows the look on an accent head (a halo) is painted per look already (followAccents): a whole-fixture
        // colour reaches it here only when it follows
        for (const [h, comps] of r.heads) {
          const color = painted.get(h) ?? (r.accent.has(h) && !r.follow ? undefined : wholeColorAt(painted.get(-1), h));
          if (!color) continue;
          for (const [comp, off] of Object.entries(comps) as [ColorComponent, number][]) {
            const ceiling = r.colourCeil.get(off) ?? 255;
            write(off, Math.min((color[comp] ?? 0) * ceiling * colorScale, ceiling)); // a hard bound: a colour above 1 never passes it
          }
        }
      }
      if (gated) {
        // What the show holds under each raw dimmer or colour offset, read now, before any raw channel
        // goes down (a neighbour patched on the same addresses must not hand over its own raw dose).
        const held = new Map<number, number>();
        for (const offset of gated.keys()) held.set(offset, buf[base + offset] ?? 0);
        // Under a look that doses itself by its dimmer, only what else lights the fixture holds it up:
        // the machine weight and the looks dosing their colours (alone, it rises from black).
        const underOwnDimmer = r.levelDimmer ? undefined : intensity * 255 * Math.min(1, (machine ?? 0) + selfDosed);
        // The fixture's light is dosed once (T35): a raw dimmer, or a raw colour of a fixture without a dimmer, by
        // the intensity (grand master, DCAs) — the byte held under it carries it already, and rawOver and
        // heldUnderDimmer are linear in (values, held byte) —; and each look's `level` once, on what doses its
        // light: its dimmer when it doses itself by it, its colours otherwise (as its weight does).
        const classOf = (look: string) => ({ byColour: byColour.has(look), byDimmer: byDimmer.has(look) });
        // A head the frame places is placed by the motion layer alone (T25): a look's raw pan/tilt reached it as a
        // claim of that layer (show/motion-controller.ts), so the bytes are not written here — the look is still classed above.
        const placed = frame.positions.has(patch.id) ? motionOffsets(r) : undefined;
        const dose = (writes: RawWrite[], channel: "dimmer" | "colour", by: number): RawWrite[] =>
          writes.map((x) => {
            const f = by * (rawLevelApplies(channel, classOf(x.look)) ? (x.level ?? 1) : 1);
            return f === 1 ? x : { ...x, value: x.value * f };
          });
        rawPass.push(() => {
          for (const [offset, writes] of gated) {
            if (placed?.has(offset)) continue;
            const kept = held.get(offset) ?? 0;
            const functions = writes.filter((x) => isFunction(offset, x.value));
            if (functions.length) {
              write(offset, rawValue(functions)); // a function of a capped colour channel: as it is
              continue;
            }
            if (r.dimmers.includes(offset)) {
              const dosed = dose(writes, "dimmer", intensity);
              write(offset, rawOver(dosed, heldUnderDimmer(dosed, kept, underOwnDimmer, (look) => byColour.has(look))));
            } else if (colorOffsets.has(offset) || accentOffsets.has(offset)) write(offset, rawOver(dose(writes, "colour", hasDimmer ? 1 : intensity), kept));
            else write(offset, rawValue(writes)); // a machine channel: verbatim, a machine never fades
          }
        });
      }
    }
    for (const pass of rawPass) pass();
    for (const pass of offPass) pass();
    return errors;
  }

  /**
   * The colour wheel of a lamp on this frame (wheelFrame): it follows the look whose colour wins there, on the full
   * heads only (an accent head, a halo, chooses no slot). Keeps the slot held and when it changed in `wheels`.
   */
  private wheelOn(id: string, r: ResolvedFixture, wheel: Wheel, color: Color | undefined, frame: AttributeFrame, wheels: Map<string, WheelChoice>, at: { now: number; merge: LooksMerge }): WheelFrame {
    const full = (heads: ReadonlyMap<number, Color>) => new Map([...heads].filter(([h]) => !r.accent.has(h)));
    const paints: LookPaint[] = (frame.paintedBy.get(id) ?? []).flatMap((p) => {
      const heads = full(p.heads);
      return heads.size ? [{ ...p, heads, ...(p.hues ? { hues: full(p.hues) } : {}) }] : [];
    });
    const w = wheelFrame(wheel, paints, color, wheels.get(id), at);
    // nothing asked (nothing painted, or black): the slot held stays, and no colour asked is told
    if (w.pick) wheels.set(id, { slot: w.pick.slot.min, ...(w.changedAt === undefined ? {} : { changedAt: w.changedAt }), ...(w.asked ? { asked: w.asked, gap: w.pick.gap } : { gap: 0 }) });
    return w;
  }

  /**
   * Logical position → pan/tilt channels (inversion, swap, 16-bit), first bounded to the head's useful stops (T8,
   * `orientation.limits`: a guard on the bytes, before the inversion). `unbounded`: written as given — a head frozen
   * hard (T26) stays where it is held, even when its stops have changed since.
   */
  writePosition(r: ResolvedFixture, at: Position, write: (offset: number, value: number) => void, { unbounded = false }: { unbounded?: boolean } = {}): void {
    const o = r.patch.orientation;
    const stops = unbounded || !o?.limits ? undefined : { panMax: r.panMax, tiltMax: r.tiltMax, limits: o.limits };
    const p = stops ? boundPosition(stops, at) : at;
    // each logical axis → its channel (swap) and its direction (inversion)
    const put = (axis: "pan" | "tilt") => {
      const ch = (o?.swapPanTilt ? (axis === "pan" ? r.tilt : r.pan) : r[axis]) ?? undefined;
      if (!ch) return;
      const inverted = axis === "pan" ? o?.invertPan : o?.invertTilt;
      const v = inverted ? 1 - p[axis] : p[axis];
      const v16 = Math.round(Math.max(0, Math.min(1, v)) * 65535);
      let coarse = v16 >> 8;
      // an 8-bit axis truncates: a stop could be passed by up to one step, so the byte is brought back inside (T8)
      if (stops && ch.fine === undefined) {
        const read = (byte: number) => (inverted ? 1 - byte / 255 : byte / 255);
        const inside = (byte: number) => boundPosition(stops, { pan: 0.5, tilt: 0.5, [axis]: read(byte) })[axis];
        for (let n = 0; n < 2; n++) {
          const gap = inside(coarse) - read(coarse);
          if (Math.abs(gap) < 1e-9) break;
          coarse = Math.max(0, Math.min(255, coarse + (gap > 0 === !inverted ? 1 : -1)));
        }
      }
      write(ch.coarse, coarse);
      if (ch.fine !== undefined) write(ch.fine, v16 & 255);
    };
    put("pan");
    put("tilt");
  }

  /**
   * What each fixture shows, read back from the DMX output (after rules, console parks and
   * Blackout): one screen colour per head (or one for a head-less fixture), dimmer applied.
   * For the live 2D preview.
   */
  displayColors(buffers: readonly Uint8Array[], only?: ReadonlySet<string>): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    for (const patch of this.fixtures.list()) {
      if (only && !only.has(patch.id)) continue; // a preview reads its own fixtures only (look.frames)
      const r = this.resolve(patch.id);
      const buf = buffers[patch.universe - 1];
      if ("error" in r || !buf) continue;
      // an absent fixture sends nothing: dark, even where it shares channels with an installed one
      const off = this.absent.has(patch.id);
      const at = (o: number) => (off ? 0 : (buf[patch.address - 1 + o] ?? 0) / 255);
      const dimmer = r.dimmers.length ? Math.max(...r.dimmers.map(at)) : 1;
      if (r.levelDimmer && r.dimmers.length) {
        // white only where 0 means open white (a lamp, or CMY channels); a fixture with additive colour channels
        // (RGB split into functions, a laser wheel) is dark when they sit at 0
        const subtractive = r.mode.channels.every((n) => {
          const c = r.def.channels.get(n)?.color;
          return !c || c === "cyan" || c === "magenta" || c === "yellow";
        });
        let color: Color = subtractive ? { white: 1 } : {};
        if (r.lampOnly && r.wheel) {
          // found by range: the value sent is the slot's middle, a raw look may write its edge
          const slot = slotAt(r.wheel.slots, off ? 0 : (buf[patch.address - 1 + r.wheel.offset] ?? 0));
          if (slot) color = slot.color;
        }
        out[patch.id] = [displayHex(Object.fromEntries(Object.entries(color).map(([k, x]) => [k, (x ?? 0) * dimmer])) as Color)];
        continue;
      }
      // a lamp without a dimmer shows nothing; a fixture no colour paints, without a dimmer either, shows its dark heads
      if (r.lampOnly) continue;
      // the full heads only: an accent head (a halo) is no visible colour of the fixture (venue/heads.ts)
      out[patch.id] = [...r.heads].filter(([h]) => !r.accent.has(h)).map(([, comps]) => {
        const c: Color = {};
        for (const [comp, offset] of Object.entries(comps) as [ColorComponent, number][]) c[comp] = Math.min(1, at(offset) * (255 / (r.colourCeil.get(offset) ?? 255))) * dimmer; // full colour is the top of the level range
        return displayHex(c);
      });
    }
    return out;
  }

  /**
   * Fixtures whose output sits in a strobe range, for the live preview: the frequency in Hz when
   * the definition gives it, null when it only says « slow to fast ».
   */
  strobing(buffers: readonly Uint8Array[], only?: ReadonlySet<string>): Record<string, number | null> {
    const out: Record<string, number | null> = {};
    for (const patch of this.fixtures.list()) {
      if (only && !only.has(patch.id)) continue; // a preview reads its own fixtures only (look.frames)
      if (this.absent.has(patch.id)) continue;
      const r = this.resolve(patch.id);
      const buf = buffers[patch.universe - 1];
      if ("error" in r || !buf) continue;
      r.mode.channels.forEach((name, off) => {
        const ch = r.def.channels.get(name);
        const v = buf[patch.address - 1 + off] ?? 0;
        // a capped colour channel past its ceiling, in a range that runs a function (a program, a rainbow): it is on, whatever the colour shown
        const ceiling = r.colourCeil.get(off);
        if (ceiling !== undefined && v > ceiling && ch?.capabilities.some((c) => v >= c.min && v <= c.max && runsFunction(c))) out[patch.id] = out[patch.id] ?? null;
        // the tag is deduced from the label (« No strobe » carries it): on a colour channel the range must also read as a function
        if (!ch?.capabilities.some((c) => c.tags.includes("strobe") && v >= c.min && v <= c.max && (!ch.color || runsFunction(c)))) return;
        const hz = strobeHz(v, ch);
        out[patch.id] = hz === undefined ? (out[patch.id] ?? null) : Math.max(hz, out[patch.id] ?? 0);
      });
    }
    return out;
  }

  /**
   * Where each placed fixture's beam goes, for the live preview: a moving head from the pan/tilt it
   * outputs (inversions and swap undone), another from its orientation; unit vectors, stage frame,
   * with the beam opening in degrees when the definition gives it. Fixtures neither placed nor
   * oriented have none.
   */
  beams(buffers: readonly Uint8Array[], zones: Zone[] = [], only?: ReadonlySet<string>): Record<string, LiveBeam> {
    const out: Record<string, LiveBeam> = {};
    const round = (d: Point3) => ({ x: Math.round(d.x * 1000) / 1000, y: Math.round(d.y * 1000) / 1000, z: Math.round(d.z * 1000) / 1000 });
    for (const patch of this.fixtures.list()) {
      if (only && !only.has(patch.id)) continue; // a preview reads its own fixtures only (look.frames)
      if (!patch.position || this.absent.has(patch.id)) continue;
      const r = this.resolve(patch.id);
      const buf = buffers[patch.universe - 1];
      if ("error" in r || !buf) continue;
      const d = r.pan || r.tilt ? this.pointingOf(r, buf) : patch.orientation ? beamDirection(patch.orientation) : undefined;
      if (!d) continue;
      // where the light lands: the floor of the zone under it, 2 m out otherwise
      const { floor, ...to } = landing(patch.position, d, zones);
      const gobo = r.goboWheels && projectedGobo(r.goboWheels, buf, patch.address - 1);
      out[patch.id] = { ...round(d), to: round(to), ...(gobo && { gobo, ...(floor && { goboOnFloor: true }) }), ...(r.beamAngle ? { angle: this.openingOf(r, buf) } : {}) };
    }
    return out;
  }

  /** The beam opening (degrees) now: within the lens' range by the zoom channel, else the widest. */
  openingOf(r: ResolvedFixture, buf: Uint8Array): number {
    if (!r.beamAngle || r.beamAngleMin === undefined || !r.zoom) return r.beamAngle ?? 0;
    const v = (buf[r.patch.address - 1 + r.zoom.offset] ?? 0) / 255;
    return Math.round(r.beamAngleMin + (r.zoom.opens ? v : 1 - v) * (r.beamAngle - r.beamAngleMin));
  }

  /**
   * Pan/tilt channel bytes → logical position: the exact inverse of writePosition (16-bit, swap, inversion) — what is
   * read here then written again gives the same bytes. `byteAt` gives the byte at an offset of the fixture's mode,
   * undefined when it is not known: an axis without its coarse byte is left out, a fine byte not given counts as 0
   * (a scene that writes the coarse channel alone).
   */
  readPosition(r: ResolvedFixture, byteAt: (offset: number) => number | undefined): Partial<Position> {
    const read = (ch?: CoarseFine): number | undefined => {
      const coarse = ch && byteAt(ch.coarse);
      if (!ch || coarse === undefined) return undefined;
      return ch.fine !== undefined ? (coarse * 256 + (byteAt(ch.fine) ?? 0)) / 65535 : coarse / 255;
    };
    let [pan, tilt] = [read(positionChannel(r, "pan")), read(positionChannel(r, "tilt"))];
    const o = r.patch.orientation;
    if (o?.invertPan && pan !== undefined) pan = 1 - pan;
    if (o?.invertTilt && tilt !== undefined) tilt = 1 - tilt;
    return { ...(pan === undefined ? {} : { pan }), ...(tilt === undefined ? {} : { tilt }) };
  }

  /** The logical position a moving head has in the output; an axis it does not have is left out. */
  sentPosition(r: ResolvedFixture, buf: Uint8Array): Partial<Position> {
    const at = r.patch.address - 1;
    return this.readPosition(r, (offset) => buf[at + offset] ?? 0);
  }

  /** Where a moving head points from the pan/tilt in the output (inversions and swap undone). */
  pointingOf(r: ResolvedFixture, buf: Uint8Array): { x: number; y: number; z: number } {
    const { pan = 0.5, tilt = 0.5 } = this.sentPosition(r, buf);
    return pointing(aimSetupOf(r)!, { pan, tilt });
  }

  /**
   * DMX slots (0-based, per universe) holding pan/tilt: kept on Blackout so heads do not swing. Not
   * an absent fixture's: its pan/tilt slots may be an installed fixture's dimmer, kept lit otherwise.
   */
  positionSlots(): Map<number, number[]> {
    const out = new Map<number, number[]>();
    for (const patch of this.installed()) {
      const r = this.resolve(patch.id);
      if ("error" in r) continue;
      const offs = [r.pan?.coarse, r.pan?.fine, r.tilt?.coarse, r.tilt?.fine].filter((x): x is number => x !== undefined);
      if (!offs.length) continue;
      const list = out.get(patch.universe) ?? [];
      list.push(...offs.map((o) => patch.address - 1 + o));
      out.set(patch.universe, list);
    }
    return out;
  }
}
