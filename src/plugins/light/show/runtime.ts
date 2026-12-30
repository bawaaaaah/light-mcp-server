/**
 * Show runtime: the playing state of a show on a venue, rendered into DMX on every engine frame.
 *
 * Pipeline (docs/architecture.md): active looks → canvas colours (scaled, fixture by fixture, by the
 * masters of the groups that include them and do not already dose the fixture, skipping fixtures of
 * groups that exclude them) → intensity per fixture = grand master × the master of every DCA covering
 * it, each once (show/dca.ts) → venue.toDmx, raw dimmers dosed like painted ones → channel faders.
 *
 * The looks' playback (launches, fades, crossfades), the levels and the rules live here; the motion layer (positions,
 * targets, named positions, paths, locks) is show/motion-controller.ts and the colours applied by hand
 * show/colour-layer.ts, each reading the runtime through a narrow host interface. The public methods of both stay on
 * ShowRuntime as one-line delegates.
 */
import { IDENTIFY_MS, identificationVisible, identifyLight, isolatedLight, isSteadyLight, paintIdentification, type IdentifyLight } from "./fixture-identify.js";
import { ModeDependencies, isDependencyEdit } from "../venue/mode-dependencies.js";
import { createHash } from "node:crypto";
import { isPhysicalModeObservation } from "../venue/physical-mode.js";
import { UNIVERSE_SLOTS } from "../venue/patch-check.js";
import { planFixtureReferences, type Remap } from "../venue/mode-change.js";
import type { Collection, FolderStore } from "../data/store.js";
import { Glide } from "../engine/glide.js";
import type { RawClass } from "./partial-look.js";
import { LookPlayer, ease } from "../engine/player.js";
import { MANUAL_COLOUR_FADE_MS } from "./manual-colour.js";
import { ColourLayer } from "./colour-layer.js";
import { generateSteps, OFF, scaleColor, type Step, type Technique } from "../engine/techniques.js";
import type { Position } from "../engine/move.js";
import { emptyMotionState, FALLBACK_BPM, type HeadStatus, type LockLevel } from "../engine/motion.js";
import type { AimOptions } from "../venue/aim.js";
import type { ColorComponent, FixtureChannel } from "../venue/qxf-import.js";
import { motionOffsets, verbatimOffsets, type TrackLayer } from "../venue/tracks.js";
import { aboveCeiling, functionAbove } from "../venue/heads.js";
import { emptyFrame, type AttributeFrame, type Canvas, type ResolvedFixture, type Venue, type WheelChoice } from "../venue/venue.js";
import { AUTO_WHITE, addWeighted, givesColour, mergeColors, rawLevelApplies, settle, splitByShown, weighted, wholeColorAt, type Color, type FrameColors, type RawWrite, type WeightedColors } from "../venue/frame-merge.js";
import { slotHex } from "../venue/color-wheel.js";
import type { PathWarning } from "../venue/path-check.js";
import { applyHolds, applyRules, applySpeeds, applySteady, ruleApplies, RuleProgramSchema, RuleSchema, rulesInForce, type Clamp, type Rule, type RuleProgram } from "../rules/rules.js";
import { holdAtRest, isBuiltinRule, RESET_RULE_ID, RESET_WINDOW_MS, resetChannels, resetProtectionRule, type ResetChannel } from "../rules/reset-protection.js";
import { affectedGroups, proposeTypeGrouping, type ExistingGroup, type TypeGrouping } from "../venue/grouping.js";
import { beamCrosses, ZoneSchema, zoneOf, type Zone } from "../venue/stage.js";
import type { PathStop, StopPosition } from "../engine/path.js";
import { dcaLevel, DcaIndex } from "./dca.js";
import { carriesLight, Doses, isLight, type LightOffsets } from "./doses.js";
import { cellChoices, fixturesChosen } from "./fixture-colour.js";
import { ChannelFaderSchema, GroupSchema, LookSchema, PaletteSchema, PositionPresetSchema, ShowSettingsSchema, SnapshotSchema, TargetSchema, type ChannelFader, type Group, type Look, type Palette, type PositionPreset, type ShowSettings, type Snapshot, type SubLook, type Target } from "./model.js";
import { MAX_SUB_LOOK_DEPTH, subLookIssueMessage } from "./sub-looks.js";
import { PlaybackOwners, automaticLaunch, playbackSettings, recallCaller, samePlayback, type LaunchCaller, type PlaybackSettings } from "./playback-owners.js";
import type { HeadNow } from "./position-presets.js";
import type { Bounds, Point3, TargetHold } from "../venue/target-aim.js";
import { hardenLock, lockOf, lockState, type HeadFlips, type MotionLockState } from "./motion-lock.js";
import { MotionController, type GoneKind, type MotionExplanation, type MotionRun } from "./motion-controller.js";
import { chainDue, chainFollowers, type ChainClocks } from "./look-chain.js";
import { exitProgress, faderByte, faderTravel, played, seedOf, type TempoSource } from "./runtime-pure.js";
import { TEMPO_BOUNDS, UNBOUNDED_TAP_BOUNDS } from "../timing/tempo.js";
import { say } from "../../../core/lang.js";
import { ANSWERING_ORIGINS, CommandError } from "../commands/registry.js";

/** How a snapshot puts its motion lock back (T26): `exact` (snapshot.recall, decision Q3), or `harden` only (the Panic's safe snapshot and the startup snapshot, decisions D1 and D2). */
export type SnapshotLockMode = "exact" | "harden";

/** How long a Panic stays undoable. */
export const PANIC_UNDO_MS = 60_000;

/** strictBounds: the frame the heads' speed is first measured from lies one output frame (44 Hz) before the first sample. */
const STRICT_FRAME_MS = 23;
/** strictBounds: the first seconds of a launch are played, a frame this often — closer past the tempo this spacing was set for, so that no more beats pass between two frames. */
const STRICT_WINDOW_MS = 4000;
const STRICT_STEP_MS = 200;
/** strictBounds: how far ahead the arrival frame is played — past the longest fade and the longest glide (64 beats at a slow tempo). */
const STRICT_ARRIVAL_MS = 600_000;

interface ActiveLook {
  look: Look;
  player: LookPlayer;
  settings: PlaybackSettings;
  order: number;
  priority: number;
  wasHeld: boolean;
  caller: LaunchCaller;
  blockedLinks: Set<string>;
  /** The clocks when this look was installed: its hand-over (T59) counts from there. */
  chainFrom: ChainClocks;
  /** Why its hand-over could not happen: it is not tried again until the look is edited or launched anew. */
  chainFailed?: string | undefined;
}

export type { LaunchCaller } from "./playback-owners.js";

/** CPU time (ms) one `sampleLook` call may take on the engine's thread before it returns the frames made so far. */
export const SAMPLE_BUDGET_MS = 8;
/** The furthest step a random or weighted order is drawn to for a sample (the draw is sequential). */
export const SAMPLE_MAX_STEPS = 20_000;

/** How `ShowRuntime.sampleLook` plays a look in memory (docs/specs/ui-dashboards.md, « Visualiser »). */
export interface LookSampleOptions<R = LookSample> {
  /** « Seul » (default): alone and at full; « Avec ce qui joue »: over what plays now, as `go` would launch it. */
  mode?: "alone" | "live";
  /** Live: the seconds since its launch the viewer is at (the launch is put that long ago). */
  at?: number;
  /** The tempo to time the frames at (the clock's otherwise). */
  bpm?: number;
  budgetMs?: number;
  /** The CPU clock of the budget (ms), injectable. */
  cpuNow?: () => number;
  /** Reads each frame inside the budget (look.frames decodes it); `fixtures`: those of the looks launched. */
  read?: (sample: LookSample, fixtures: ReadonlySet<string>) => R;
}

/** One frame of a look played in memory. */
export interface LookSample {
  at: number;
  step?: number;
  buffers: Uint8Array[];
  untouched: string[];
  errors: string[];
}

export interface LookLaunch {
  started: boolean;
  released: string[];
  subLooks?: { started: string[]; skipped: { id: string; reason: string }[] };
  warnings?: string[];
}

type LaunchCheck = { ancestors: string[]; link: SubLook } | { rebuild: true };

interface LaunchWalk {
  now: number;
  beats: number;
  caller: LaunchCaller;
  recheckLinks?: boolean;
  root?: { id: string; playbackGroup?: string };
  released: Set<string>;
  started: Set<string>;
  skipped: { id: string; reason: string }[];
  touched: Set<string>;
}

/**
 * The palette revision a player was built under: a look queued while its palette changes keeps a player that
 * paints the old palette, so starting it again must rebuild it instead of resuming that copy.
 */
interface ReleasingLook {
  priority: number;
  look: Look;
  player: LookPlayer;
  stopTime: number;
  exitFade: number;
  rev: number;
  /** Fixtures with tracks (T5): the crossfade whose sheet it shared when it was stopped (ShowRuntime.sharedSheet), while that one lasts. */
  shared?: string;
}

/** A look leaving through a crossfade: its weight goes from `start` to 0 over `dur` seconds from `t`. */
interface Leaving {
  priority: number;
  look: Look;
  player: LookPlayer;
  start: number;
  t: number;
  dur: number;
  rev: number;
  /**
   * Fixtures with tracks (T5): it was stopped while it was coming back (Crossfade.rank) — this share of its weight
   * still lies at the rank it had before, in `sheet` when that part kept one of its own.
   */
  left?: { rank: number; share: number; sheet?: string };
}

/**
 * A look coming in over the looks of its exclusive group that it released (docs/specs/engine-effects-
 * timing.md, « Fondu enchaîné »): it rises over `tIn` seconds from `t0` while they go, their weights adding up
 * on the cells they share. `from` is the weight it already had when it starts again in mid-fade (0 when it
 * comes in over nothing): it rises from there, not from black. Kept under the id of the incoming look; once
 * that look has left or is gone, the others go on leaving under a key of their own (`tIn` 0).
 */
interface Crossfade {
  t0: number;
  tIn: number;
  from: number;
  outgoing: Leaving[];
  /** The launch rank its incoming look had when it started again while leaving (`from` > 0): where the part of it still leaving lies on a fixture with tracks (T5). */
  rank?: number;
  /** That part keeps a sheet of its own (it released other looks as it came back: they cross with what rises of it, not with what it still had). */
  apart?: boolean;
}

/** Everything a speculative launch can change. The copies share immutable look definitions only. */
class Playback {
  readonly active = new Map<string, ActiveLook>();
  readonly releasing = new Map<string, ReleasingLook>();
  readonly crossfades = new Map<string, Crossfade>();
  readonly sharedSheet = new Map<string, string>();
  readonly parked = new Map<string, { look: Look; player: LookPlayer; rev: number }>();
  constructor(readonly owners = new PlaybackOwners()) {}

  fork(noteRank: (source: LookPlayer, copy: LookPlayer) => void): Playback {
    const next = new Playback(this.owners.fork());
    const players = new Map<LookPlayer, LookPlayer>();
    const fork = (source: LookPlayer): LookPlayer => {
      let copy = players.get(source);
      if (!copy) {
        copy = source.fork();
        players.set(source, copy);
        noteRank(source, copy);
      }
      return copy;
    };
    for (const [id, a] of this.active) next.active.set(id, { ...a, player: fork(a.player), blockedLinks: new Set(a.blockedLinks) });
    for (const [id, a] of this.releasing) next.releasing.set(id, { ...a, player: fork(a.player) });
    for (const [id, a] of this.parked) next.parked.set(id, { ...a, player: fork(a.player) });
    for (const [id, c] of this.crossfades) next.crossfades.set(id, { ...c, outgoing: c.outgoing.map((o) => ({ ...o, player: fork(o.player) })) });
    for (const [id, key] of this.sharedSheet) next.sharedSheet.set(id, key);
    return next;
  }
}

/**
 * One frame being composed (`ShowRuntime.compose`): its instant, the frame it builds and the errors it says, and what
 * its steps share, all dropped with the frame.
 */
interface ComposePass {
  readonly now: number;
  readonly beats: number;
  readonly frame: AttributeFrame;
  readonly errors: string[];
  /** Who doses what on this frame (show/dca.ts): one snapshot. */
  readonly doses: Doses;
  /**
   * Raw channels of the looks, by fixture then offset: every look's write with its weight and its sheet — a crossfade
   * and the looks it replaces share one (`x:<incoming>`), any other look has its own — so that venue.toDmx shares a
   * channel inside a sheet and keeps the highest sheet (rawOver).
   */
  readonly lookChannels: Map<string, Map<number, RawWrite[]>>;
  /**
   * The fixtures whose tracks are enabled (T5, venue/tracks.ts), with their verbatim offsets (pan/tilt, past their mode):
   * the looks reach them as layers (layerOf), not through the colours and raw channels — but for those offsets, which
   * stay raw. `trackColours`: their colour offsets.
   */
  readonly trackFixtures: Map<string, (offset: number) => boolean>;
  readonly trackColours: Map<string, Set<number>>;
  /** Per canvas, whether it reaches a fixture with tracks (touchesTracks). */
  readonly reachesTracks: Map<string, boolean>;
  /** The launch rank of each layer laid on a fixture with tracks: they stack by it. */
  readonly ranks: Map<TrackLayer, number>;
  /** What each look paints at full (atFull), once per player and frame. */
  readonly full: Map<LookPlayer, FrameColors>;
  /** Wheel hues during step attacks, painted once per player and frame. */
  readonly wheelAttack: Map<LookPlayer, FrameColors | null>;
  /** Colour maps painted at fade 1 and masters 1: already at full, no second paint needed. */
  readonly full1: WeakSet<FrameColors>;
  /** The raw writes each row of a look's colour choices take out (rawSkipped), once per row and frame. */
  readonly rawSkip: Map<readonly number[], ReadonlySet<number> | undefined>;
}

/** What `ShowRuntime.explainChannel` answers: `intensity` is absent when no fixture owns the channel. */
export interface ChannelExplanation {
  blockedBy?: ReturnType<ModeDependencies["blocking"]>;
  /** `head`: the colour head (0-based) the channel drives on a fixture with several; `accent` when that head is an accent one (a halo). */
  fixture: { id: string; name: string; offset: number; channel: string | undefined; attribute: FixtureChannel["attribute"] | undefined; definition: boolean; head?: number; accent?: true } | undefined;
  /**
   * `dcas`: every DCA covering the fixture, each once — `own` is the factor really multiplied, `effective` its
   * level with the groups above it (display); `factor` = grand master × the `own` of each. `dosesRaw`: the channel
   * carries the fixture's light (its dimmer, or a colour of a fixture without one) and a look writes it raw: the
   * intensity doses that write too.
   */
  intensity?: {
    grandMaster: number;
    grandMasterSent: number;
    dcas: { id: string; name: string; own: number; effective: number }[];
    factor: number;
    dosesRaw?: true;
  };
  /** A colour channel cut into functions: looks paint it up to `value` only (the top of its level range), never into `above` (the function that starts past it). */
  ceiling?: { value: number; above?: string };
  /** Not a light channel (a machine channel, pan/tilt, an offset off the definition): neither the grand master nor any DCA doses it. */
  undosed?: true;
  /** A light channel channel faders hold: the DCAs they are linked to (with the groups above, each once, but those in `intensity`) dose the looks writing it, by `factor`. */
  faderDcas?: { dcas: { id: string; name: string; own: number }[]; factor: number };
  /**
   * The channel faders on it: `travel` is the level sent within its range (0..1 of 255); `effective` is the fader's own
   * value there as the frame computes it (Doses.faderValue): `travel` × each DCA of `dcas` once × `grandMaster` when
   * given; `doses` on a colour fixture's dimmer, which it doses.
   */
  faders: { id: string; name: string; level: number; sent: number; travel: number; dca: string | undefined; effective: number; dcas: { id: string; name: string; own: number }[]; grandMaster?: number; doses?: true }[];
  /**
   * Looks writing the channel as a raw channel; `leaving` for one fading out (an exit fade, or under a crossfade): it
   * still counts. `level`: what the groups including the look give it on this channel (lookLevelOn), when below 1 and
   * venue.toDmx applies it there (rawLevelApplies). `heldDark`: a look staying dark without a colour (look.dimmerAlone
   * « dark ») whose dimmer is held back now, since no look colours the fixture (frame-merge givesColour, paintsBody).
   */
  rawLooks: { id: string; name: string; leaving?: true; level?: number; heldDark?: true }[];
  /** `name`: the rule's, when it is still in force (the built-in Reset protection's among them). */
  clamps: (Pick<Clamp, "rule" | "from" | "to"> & { name?: string })[];
  /** The fixture has Reset channels, held at rest by the built-in rule: `fixture.reset` resets it on purpose. */
  resettable?: true;
  /**
   * A colour channel: the looks whose canvas reaches its head (or the whole fixture, or, for a halo that follows, a
   * full head), in the order they compose. `leaving` for one fading out (an exit fade, or under a crossfade); `covered`
   * for a playing look a later playing look covers there (`looksMerge: "last"`): its colour does not show. `level`: as
   * for `rawLooks`.
   */
  paintingLooks?: { id: string; name: string; leaving?: true; covered?: true; level?: number }[];
  /** The colour wheel of a lamp-only fixture: the slot it holds (its real colour) and, while a look asks a colour of it, that colour and the gap between them (OKLab, 0 = the same). */
  wheel?: { slot: string; color: string; asked?: string; gap: number };
  /** Its Reset channels (the range a voluntary reset sends), and the seconds left while one runs. */
  reset?: ResetPreview & { secondsLeft?: number };
  /** On a fixture whose tracks are enabled (T5): whether this channel follows the transitions or jumps (pan/tilt left out: the motion layer's). */
  track?: "fade" | "jump";
  /**
   * A pan or tilt channel of a moving head: who places it (the motion layer, T25). `axis` is the logical axis the
   * channel drives (the other one on a head whose axes are swapped); `owner` the winning claim ("manual", "look:<id>",
   * "target:<id>"; null for a lock, a Panic hold and the rest position) and `name` its look's; while a glide runs,
   * `from` → `to` (0..1 of the travel) and the milliseconds left. `masked`: who else claims the axis and is beaten,
   * `released` when it was handed back. Looks that write the channel raw are listed in `rawLooks` only when they hold the axis.
   */
  motion?: MotionExplanation;
}

export interface ResetPreview {
  channels: ResetChannel[];
  signature: string;
}

export class ShowRuntime {
  readonly palettes: Collection<Palette>;
  readonly looks: Collection<Look>;
  readonly groups: Collection<Group>;
  readonly faders: Collection<ChannelFader>;
  /** Show-level rules; venue/type rules live in the venue store. */
  readonly rules: Collection<Rule>;
  readonly venueRules: Collection<Rule>;
  readonly programs: Collection<RuleProgram>;
  /** Active rule program (one at a time), or none. */
  activeProgram: string | undefined;
  readonly zones: Collection<Zone>;
  readonly snapshots: Collection<Snapshot>;
  /** Targets (T24): 3D points the moving heads follow, engaged by hand or followed by a look's `move.at.target`. */
  readonly targets: Collection<Target>;
  /** Named positions (T32, collection `positions`): pan/tilt per head or a 3D point, recalled by hand or followed by a look. */
  readonly positionPresets: Collection<PositionPreset>;
  settings: ShowSettings;
  /** Values moved by the rules on the last frame (for the UI and the AI). */
  lastClamps: Clamp[] = [];
  /** Smoothed faders (docs/specs/groups-masters.md, « Lissage »): the levels sent, gliding to the levels asked. */
  private faderGlide = new Glide();
  get glide(): Glide { return this.faderGlide; }
  private playback = new Playback();
  /** The saved player ranks during recall, independent of the order in which the graph is replayed. */
  private recalledRanks: Map<string, number> | undefined;
  /** During a synchronous recall only: the edges that really played, and the relative order of their parents. */
  private recalling: Map<string, { order: number; children: Set<string>; blocked: Set<string> }> | undefined;
  private get active(): Map<string, ActiveLook> { return this.playback.active; }
  /**
   * When each player was (re)launched, in order: the layers of a fixture with tracks (T5) stack by it, so that a look
   * leaving keeps its place among the others while it fades instead of dropping under the ones still playing.
   */
  private readonly launchOrder = new WeakMap<LookPlayer, number>();
  private launches = 0;
  /**
   * Fixtures with tracks only (T5): the crossfade (by key) whose sheet a look (by id, active or the key of its own
   * crossfade) shares — a look that starts again while it leaves beside others (the tail of a crossfade stopped
   * midway) keeps sharing their sheet while they last, or the weights that made one mean would part into two sheets
   * in one frame. The other fixtures keep the sheets they always had.
   */
  private get sharedSheet(): Map<string, string> { return this.playback.sharedSheet; }
  /** Looks stopped with an exit fade, still fading to black (not active). */
  private get releasing(): Map<string, ReleasingLook> { return this.playback.releasing; }
  /** Looks coming in over the ones they replaced (by incoming look id); the leaving ones are not active. */
  private get crossfades(): Map<string, Crossfade> { return this.playback.crossfades; }
  /** palette id → number of edits: a queued look whose palette was edited has a stale player. */
  private readonly paletteRevs = new Map<string, number>();
  private orphans = 0;
  /** group id → flash held */
  private readonly flashes = new Set<string>();
  /** Who holds each flash (a screen's live connection, "" for anything else): the last one gone, the flash goes. */
  private readonly flashHolders = new Map<string, Set<string>>();
  /** The motion layer (T25, show/motion-controller.ts): claims, manual positions, targets, named positions, locks. */
  private readonly motion: MotionController;
  /** Colours applied by hand (T41, show/colour-layer.ts): above the looks, one per fixture, until released. */
  private colours: ColourLayer;
  /**
   * « Figer les lyres » (T26): the effective lock level of each head, from the show's `motionLock` (the stricter of the
   * global lock and the head's own). A hook: everything that reads the lock goes through it.
   */
  motionLock: (head: string) => LockLevel = (head) => lockOf(this.settings.motionLock, head);
  /** The slots (0-based, per universe) the DMX console forces: the hard lock leaves them to it (decision Q4). Set by the plugin. */
  consoleSlots: () => ReadonlyMap<number, ReadonlySet<number>> = () => new Map();
  /** The output router instance and routing configuration checked when a browser confirms a Reset. */
  resetRoutingIdentity: () => string = () => "";
  private identification?: {
    light: IdentifyLight;
    until: number;
    caller: { origin: string; role?: string };
    current: () => boolean;
    cancelled: boolean;
  };
  /** The slot each colour wheel holds (venue.toDmx): kept from frame to frame, a slot changes only for one clearly closer (color-wheel.ts). */
  private readonly wheels = new Map<string, WheelChoice>();
  /**
   * While a look is sampled alone (`sampleLook`, the look editor's visualizer): the grand master, the DCAs and the channel
   * faders count as at full, so that the frames show the look itself, whatever the desk holds.
   */
  private alone = false;
  private replaying = false;
  lastErrors: string[] = [];

  constructor(
    readonly store: FolderStore,
    readonly venue: Venue,
    private readonly tempo: TempoSource,
    private readonly now: () => number = () => performance.now(),
  ) {
    this.palettes = store.collection("palettes", PaletteSchema);
    this.looks = store.collection("looks", LookSchema);
    this.groups = store.collection("groups", GroupSchema);
    this.faders = store.collection("faders", ChannelFaderSchema);
    this.rules = store.collection("rules", RuleSchema);
    this.venueRules = venue.store.collection("rules", RuleSchema);
    this.programs = store.collection("programs", RuleProgramSchema);
    this.zones = venue.store.collection("zones", ZoneSchema);
    this.snapshots = store.collection("snapshots", SnapshotSchema);
    this.targets = store.collection("targets", TargetSchema);
    this.positionPresets = store.collection("positions", PositionPresetSchema);
    this.settings = store.readManifest("show.json", ShowSettingsSchema, ShowSettingsSchema.parse({}));
    this.venue.absent = new Set(this.settings.absentFixtures);
    this.motion = new MotionController({
      venue,
      looks: this.looks,
      targets: this.targets,
      positionPresets: this.positionPresets,
      zones: this.zones,
      tempo,
      now: () => this.now(),
      settings: () => this.settings,
      setMotionLock: (lock, { persist }) => {
        if (persist) this.saveSettings({ motionLock: lock });
        else this.settings = { ...this.settings, motionLock: lock };
      },
      motionLock: (head) => this.motionLock(head),
      consoleSlots: () => this.consoleSlots(),
      fixturesOf: (id) => this.fixturesOf(id),
      nextOrder: () => ++this.launches,
      launchOrderOf: (player) => this.launchOrder.get(player),
      claimingLooks: (at) => this.claimingLooks(at),
      activeLooks: () => this.activeLooks(),
      rulesInForce: () => this.rulesInForce(),
      zoneLookup: () => this.zoneLookup(),
    });
    this.colours = new ColourLayer({
      now: () => this.now(),
      venue,
      excludedFrom: (look) => this.excludedFrom(look),
      lightingLooks: () => [...this.active.values(), ...this.releasing.values()].map((a) => a.look),
    });
    // a patch change may put another fixture's channel on a remembered slot: the Reset protection forgets
    venue.store.onChange((e) => {
      if ((e.collection === "fixtures" && !isPhysicalModeObservation(e)) || (e.collection === "models" && !isDependencyEdit(e) && e.field !== "fadeRanges")) this.atRest.clear();
    });
    store.onChange((e) => {
      // a named position saved (a command, a version restored): the looks following it know at once what it covers
      if (e.collection === "positions" && e.kind === "put") this.motion.notePositionCoverage(e.id);
      // A look or palette edited while playing restarts with the new definition (effects stay editable live);
      // renamed, filed in a folder or annotated, it plays on untouched.
      if (e.collection === "looks") {
        if (e.kind === "delete") {
          this.drop(e.id);
          return;
        }
        const playing = this.active.get(e.id);
        const fresh = playing && this.looks.get(e.id);
        if (playing && fresh && played(fresh) === played(playing.look)) {
          playing.look = fresh;
          playing.chainFailed = undefined; // its hand-over may have changed: try it again
        }
        else if (playing) this.restart(e.id);
      }
      if (e.collection === "palettes") {
        this.paletteRevs.set(e.id, (this.paletteRevs.get(e.id) ?? 0) + 1);
        for (const a of [...this.active.values()]) if (a.look.palette === e.id) this.restart(a.look.id);
      }
    });
  }

  assertExclusiveDefinitionPublication?: () => void;
  /** Synchronous live changes may be made directly by MIDI, snapshots or show switches. */
  onAuditionInvalidated?: () => void;
  onDefinitionRecoveryRequired?: (reason: string) => void;
  /** A look handed over to another on its own (T59): no command ran, the screens must read what plays again. */
  onHandOver?: (from: string, to: string, skipped: readonly { id: string; reason: string }[]) => void;

  /** The journal is unresolved. Keep the last committed in-memory scene and prevent further
   * disk/DMX activity until an exclusive startup has verified and recovered every member. */
  requireDefinitionRecovery(): void {
    const reason = say("Migration de définition interrompue. Le moteur est suspendu jusqu’à la récupération au redémarrage.",
      "Definition recovery required. The engine is suspended until recovery on restart.");
    this.store.quarantine(reason);
    this.venue.store.quarantine(reason);
    this.onDefinitionRecoveryRequired?.(reason);
  }

  /** Raw steps are read from the playing look each frame. Retarget those references inside
   * held, fading and parked snapshots while keeping their clocks, owners and launch order. */
  prepareDefinitionPlayback(remaps: ReadonlyMap<string, Remap>, inverse: ReadonlyMap<string, Remap>, exactLooks?: ReadonlySet<string>, exactCanvases?: ReadonlySet<string>): () => void {
    const playback = this.playback;
    const entries = [...playback.active.values(), ...playback.releasing.values(), ...playback.parked.values(),
      ...Array.from(playback.crossfades.values()).flatMap(fade => fade.outgoing)];
    const updates = entries.flatMap(entry => {
      if (exactLooks?.has(entry.look.id) || exactCanvases?.has(entry.look.canvas)) throw new Error(say(
        `Le look en lecture « ${entry.look.name} » utilise des références à restaurer ou à supprimer. Arrêtez-le et attendez la fin de son fondu.`,
        `Playing look “${entry.look.name}” uses references being restored or removed. Stop it and wait for its fade to finish.`,
      ));
      const plan = planFixtureReferences(remaps, { looks: [entry.look], canvases: [], faders: [] });
      for (const row of plan.carried) {
        if (row.fate === "same") continue;
        const fixture = this.venue.fixtures.get(row.fixture);
        const back = row.to === undefined ? undefined : inverse.get(row.fixture)?.channel(row.to);
        const origin = back?.kind === "moved" ? back.to : back?.kind === "same" ? back.offset : undefined;
        if (!fixture || origin !== row.from || row.to === undefined ||
            (fixture.address + row.from <= UNIVERSE_SLOTS && fixture.address + row.to > UNIVERSE_SLOTS)) {
          throw new Error(say(
            `Le look en lecture « ${entry.look.name} » perdrait le canal de ${row.fixture} à l’offset ${row.from}.`,
            `Playback “${entry.look.name}” would lose the channel of ${row.fixture} at offset ${row.from}.`,
          ));
        }
      }
      return plan.looks.map(look => ({ entry, look }));
    });
    return () => {
      for (const { entry, look } of updates) entry.look = look;
      this.atRest.clear();
    };
  }

  reloadSettings(): void {
    this.onAuditionInvalidated?.();
    this.settings = this.store.readManifest("show.json", ShowSettingsSchema, ShowSettingsSchema.parse({}));
    this.venue.absent = new Set(this.settings.absentFixtures);
    // the lock is the open show's, with its heads where that show froze them
    this.motion.frozen.reload();
  }

  saveSettings(patch: Partial<ShowSettings>): ShowSettings {
    this.onAuditionInvalidated?.();
    this.settings = ShowSettingsSchema.parse({ ...this.settings, ...patch });
    this.venue.absent = new Set(this.settings.absentFixtures);
    this.store.writeManifest("show.json", this.settings);
    return this.settings;
  }

  /** « Figer les lyres » (T26): the lock levels now, global and per head (no `held`). */
  motionLockState(): MotionLockState {
    return lockState(this.settings.motionLock);
  }

  /**
   * Sets the lock levels (global and per head) as given — the commands (lot 3) decide what may harden or loosen.
   * A head newly locked is frozen where it was really sent; a soft lock hardening is frozen again there; a head
   * unlocked forgets where it was held and glides back to what claims it (at least a second). Saved in show.json.
   */
  setMotionLock(state: MotionLockState): void {
    this.motion.frozen.setLock(state);
  }

  /** A fixture gone from the patch leaves the motion lock (T26): its own level and where it was held. Saved at once. */
  forgetLockedHead(id: string): void {
    this.motion.frozen.forgetLockedHead(id);
  }

  /** Whether new pan/tilt inversions or swap would move a hard-frozen moving head (T26): refused until it is unfrozen. */
  flipsMoveFrozen(fixture: string, before: HeadFlips, after: HeadFlips): boolean {
    return this.motion.frozen.flipsMoveFrozen(fixture, before, after);
  }

  /** Where a locked head is frozen (T26 `held`); undefined for a free head. */
  heldPosition(fixture: string): Position | undefined {
    return this.motion.frozen.heldPosition(fixture);
  }

  /** Writes a pending change of `held` now (before the show changes, on stop); a failed write is said and retried a second later, never thrown. */
  flushHeld(): void {
    if (this.store.quarantined) return;
    this.motion.frozen.flushHeld();
  }

  /** The technique with its palette applied (palettes are used by reference). */
  resolvedTechnique(look: Look): Technique {
    const t = look.technique;
    if (!look.palette) return t;
    const palette = this.palettes.get(look.palette);
    if (!palette) throw new Error(say(`palette inconnue : ${look.palette}`, `unknown palette: ${look.palette}`));
    const cols = palette.colors;
    switch (t.kind) {
      case "plat":
      case "flash":
        return { ...t, color: cols[0]! };
      case "damier":
      case "creux":
      case "masques":
        return { ...t, colors: [cols[0]!, cols[1] ?? cols[0]!] };
      case "palette":
      case "respiration":
      case "flamme":
      case "onde":
        return { ...t, colors: cols.length >= (t.kind === "palette" ? 3 : 1) ? cols : t.colors } as Technique;
      case "orage":
        return { ...t, base: cols[0]!, flash: cols[1] ?? t.flash };
      default:
        return t;
    }
  }

  /** The steps a look plays on its canvas (palette and mirror applied); `canvas`: as it is about to be written. */
  stepsOf(look: Look, canvas: Pick<Canvas, "cells" | "topology"> | undefined = this.venue.canvases.get(look.canvas)): Step[] {
    if (!canvas) throw new Error(say(`canevas inconnu : ${look.canvas}`, `unknown canvas: ${look.canvas}`));
    return generateSteps(this.resolvedTechnique(look), canvas.cells, look.mirror ?? canvas.topology === "line-mirror");
  }

  /**
   * The steps as a look shows them on its canvas (look.preview, a song's board): a cell whose fixtures it all turns off
   * (look.fixtureColour) is black, one whose fixtures it all leaves to the other looks untouched.
   */
  shownStepsOf(look: Look): Step[] {
    const steps = this.stepsOf(look);
    if (!look.fixtureColour) return steps;
    const choices = cellChoices(look, this.venue.cellTargets(look.canvas));
    return steps.map((step) => step.map((c, i) => (choices[i] === "off" ? { ...OFF } : choices[i] === "others" ? null : c)));
  }

  /** `withEntry` false: the look comes in through a crossfade, which dims it itself. */
  private build(look: Look, withEntry = true, entryFade = look.timing.entryFade): LookPlayer {
    const steps = this.stepsOf(look);
    // entry fade (« pas 0 d'entrée », a QLC+ scene's fade in): from black on the cells the look paints
    const entry = withEntry && entryFade > 0 ? steps[0]!.map((c) => (c ? OFF : null)) : null;
    return new LookPlayer(steps, entryFade === look.timing.entryFade ? look.timing : { ...look.timing, entryFade }, seedOf(look.id), entry, look.autoWhite);
  }

  /**
   * Playback fader: its DCA above 0 (and not muted) starts the looks it doses, at 0 stops them —
   * only those it started, a look launched by a button stays (like a QLC+ « Playback » slider).
   */
  syncPlayback(groupId: string, caller: LaunchCaller = {}): void {
    const g = this.groups.get(groupId);
    if (!g?.playback) return;
    const up = (g.master?.level ?? 0) > 0 && !g.master?.mute;
    for (const id of g.presets.included) {
      if (up && !this.playback.owners.direct.has(id) && this.looks.has(id)) {
        if (this.playback.owners.needsPlayback(id, groupId, caller)) this.launchRoot(id, caller, groupId);
      } else if (!up && this.playback.owners.releasePlayback(id, groupId)) this.settle(id, caller);
    }
  }

  /** After a root hold was dropped: the look stops if nothing else holds it, else plays on as its remaining holders say. */
  private settle(id: string, caller: LaunchCaller): void {
    const a = this.active.get(id);
    if (!this.playback.owners.isRoot(id) && !this.heldBy(id).length) this.stop(id);
    else if (a) this.refreshHeld(a, this.walk(caller), [id]);
  }

  /** The state just before the last Panic, kept a minute: a Panic pressed by mistake is undone. */
  private beforePanic: { snap: Omit<Snapshot, "id" | "name" | "notes">; until: number; after?: string; blackout: boolean; colours: Record<string, string> } | undefined;

  /** What a snapshot holds, timeless: two equal keys are the same live state. */
  private stateKey(blackout: boolean): string {
    const { savedAt: _t, ...s } = this.captureSnapshot(blackout);
    // the colours held by hand too (T41, review 2 m2): one applied between two Panics makes the second one the one to undo
    return JSON.stringify({ ...s, colours: this.heldColours() });
  }

  rememberBeforePanic(blackout: boolean, now = Date.now()): void {
    // A Panic again with nothing changed since the last (the finger insisted) keeps the state from
    // before the first one; anything played or moved in between makes this one the Panic to undo.
    if (this.panicUndoUntil(now) !== undefined && this.beforePanic?.after === this.stateKey(blackout)) return;
    this.beforePanic = { snap: this.captureSnapshot(blackout), blackout, until: now + PANIC_UNDO_MS, colours: this.heldColours() };
  }

  /** The state the Panic left, to tell a repeated Panic from a new one. */
  notePanicDone(blackout: boolean): void {
    if (this.beforePanic) Object.assign(this.beforePanic, { after: this.stateKey(blackout), blackout });
  }

  /** Target coordinates a fresh Panic undo could still restore, even if the current targets have moved. */
  panicUndoHasTargets(now = Date.now()): boolean {
    return this.panicUndoUntil(now) !== undefined && Object.keys(this.beforePanic?.snap.targets ?? {}).length > 0;
  }

  /** Whether a Panic can still be undone (and until when). */
  panicUndoUntil(now = Date.now()): number | undefined {
    return this.beforePanic && now <= this.beforePanic.until ? this.beforePanic.until : undefined;
  }

  /**
   * Takes the state from before the Panic, once, while it is fresh; undefined otherwise. `colours`: the colours held by
   * hand then (T41, decision C3), to put back once its looks play again (a look started takes its fixtures' colour back).
   */
  takeBeforePanic(now = Date.now()): (Snapshot & { colours: Record<string, string> }) | undefined {
    const kept = this.beforePanic;
    this.beforePanic = undefined;
    // with the lock as it was before the Panic (decision D3): one the safe snapshot hardened is given back as it was
    return kept && now <= kept.until ? { id: "avant-panic", name: "Avant le Panic", ...kept.snap, colours: kept.colours } : undefined;
  }

  /** The colours held by hand now (T41), by fixture: a release fading out holds none. */
  heldColours(): Record<string, string> {
    return this.colours.held();
  }

  /** Puts colours held by hand back (panic.undo), at once (review 2 m1: the undo puts back what showed, without a fade). */
  restoreColours(colours: Record<string, string>): string[] {
    this.onAuditionInvalidated?.();
    return this.colours.restore(colours);
  }

  /** The live state a snapshot saves: looks playing, DCA, channel faders, grand master, program, the motion lock levels (T26). */
  captureSnapshot(blackout: boolean): Omit<Snapshot, "id" | "name" | "notes"> {
    return {
      ...this.captureRoots(),
      groups: Object.fromEntries(this.groups.list().flatMap((g) => (g.master ? [[g.id, { level: g.master.level, mute: g.master.mute }]] : []))),
      faders: Object.fromEntries(this.faders.list().map((f) => [f.id, f.level])),
      grandMaster: this.settings.grandMaster,
      program: this.activeProgram,
      blackout,
      motionLock: this.motionLockState(),
      // T24, decision Q4: the targets' points and engagement (none in a show without a target: an older snapshot's shape)
      ...(this.targets.list().length ? { targets: Object.fromEntries(this.targets.list().map((t) => [t.id, { point: t.point, engaged: t.engaged, ...(t.engagedAt === undefined ? {} : { engagedAt: t.engagedAt }) }])) } : {}),
      savedAt: new Date().toISOString(),
    };
  }

  /**
   * Puts a snapshot back: its levels first (playback DCAs start their looks), then only its looks
   * play. Objects deleted since are skipped and listed. The Blackout is the caller's (engine).
   */
  applySnapshot(s: Snapshot, lock: SnapshotLockMode = "exact", caller: LaunchCaller = {}): { looks: string[]; skipped: string[] } {
    // the lock first (T26), its looks then start under it: exactly as saved, unlocking included (decision Q3), or only
    // what hardens it (the Panic's safe snapshot and the startup snapshot never unfreeze: decisions D1, D2); an older
    // snapshot leaves it. A head it locks is frozen where it is now, not where the snapshot was saved
    if (s.motionLock) this.setMotionLock(lock === "exact" ? s.motionLock : hardenLock(this.motionLockState(), s.motionLock));
    this.stopAll();
    const skipped: string[] = [];
    if (s.targets) skipped.push(...this.motion.applyTargets(s.targets));
    for (const [id, m] of Object.entries(s.groups)) {
      const g = this.groups.get(id);
      if (g) this.groups.putLive({ ...g, master: { ...g.master, level: m.level, mute: m.mute } });
      else skipped.push(id);
    }
    for (const [id, level] of Object.entries(s.faders)) {
      const f = this.faders.get(id);
      if (f) this.faders.putLive({ ...f, level });
      else skipped.push(id);
    }
    if (s.grandMaster !== undefined && s.grandMaster !== this.settings.grandMaster) this.saveSettings({ grandMaster: s.grandMaster });
    this.selectProgram(s.program && this.programs.get(s.program) ? s.program : undefined);
    skipped.push(...this.restoreRoots(s, caller, true));
    return { looks: this.activeLooks(), skipped };
  }

  isActive(lookId: string): boolean {
    return this.active.has(lookId);
  }

  activeLooks(): string[] {
    return [...this.active.keys()];
  }

  /** The independent roots only, in their original launch order. Replay their ownership along with them. */
  captureRoots(): Pick<Snapshot, "looks" | "playbackHolds" | "subLookHolds" | "lookGuards" | "lookOrder"> {
    const looks = Array.from(this.active.keys()).filter((id) => this.playback.owners.isRoot(id));
    const subLookHolds = Array.from(this.active.values()).filter((a) => a.look.subLooks?.length).sort((a, b) => a.order - b.order).map((a) => ({
      parent: a.look.id,
      children: (a.look.subLooks ?? []).filter((link) => this.heldBy(link.look).includes(a.look.id)).map((link) => link.look),
      ...(a.blockedLinks.size ? { blocked: Array.from(a.blockedLinks) } : {}),
    }));
    const lookOrder = [...this.active.values()].sort((a, b) => (this.launchOrder.get(a.player) ?? a.order) - (this.launchOrder.get(b.player) ?? b.order)).map((a) => a.look.id);
    const playbackHolds = this.playback.owners.playbackHolds();
    const guards = looks.flatMap((id) => {
      const look = this.active.get(id)?.look;
      // a restriction is kept where a recall would otherwise drop it: on the links a look holds, and on the looks it hands over to
      const guard = look?.subLooks?.length || look?.then ? this.playback.owners.savedGuards(id) : undefined;
      return guard ? [[id, guard] as const] : [];
    });
    return { looks, subLookHolds, lookOrder, ...(guards.length ? { lookGuards: Object.fromEntries(guards) } : {}), ...(this.groups.list().some((g) => g.playback) ? { playbackHolds } : {}) };
  }

  /** Remember suppressed links as well as roots. An older snapshot has no edge list and follows the definitions. */
  restoreRoots(roots: Pick<Snapshot, "looks" | "playbackHolds" | "subLookHolds" | "lookGuards" | "lookOrder">, caller: LaunchCaller = {}, legacyMasters = false): string[] {
    const before = this.recalling;
    const beforeReplaying = this.replaying;
    this.replaying = true;
    const beforeRanks = this.recalledRanks;
    try {
      this.recalling = roots.subLookHolds && new Map(roots.subLookHolds.map(({ parent, children, blocked }) => [parent, { children: new Set(children), blocked: new Set(blocked), order: ++this.launches }]));
      this.recalledRanks = roots.lookOrder && new Map(roots.lookOrder.map((id) => [id, ++this.launches]));
      return this.replayRoots(roots, caller, legacyMasters && !roots.subLookHolds && !roots.playbackHolds);
    } finally {
      this.recalling = before;
      this.replaying = beforeReplaying;
      this.recalledRanks = beforeRanks;
    }
  }

  private replayRoots(roots: Pick<Snapshot, "looks" | "playbackHolds" | "lookGuards">, caller: LaunchCaller, legacyMasters: boolean): string[] {
    const skipped: string[] = [];
    if (legacyMasters) {
      for (const group of this.groups.list()) if (group.playback) this.syncPlayback(group.id, caller);
    }
    for (const id of roots.looks) {
      try {
        if (!this.looks.has(id)) { skipped.push(id); continue; }
        const hold = roots.playbackHolds && Object.hasOwn(roots.playbackHolds, id) ? roots.playbackHolds[id] : undefined;
        const guard = roots.lookGuards && Object.hasOwn(roots.lookGuards, id) ? roots.lookGuards[id] : undefined;
        let launched = false;
        const record = (r: LookLaunch) => {
          launched = true;
          for (const child of r.subLooks?.skipped ?? []) skipped.push(`${child.id} (${child.reason})`);
        };
        if (hold) {
          for (const group of hold.groups) {
            const g = this.groups.get(group);
            if (g?.playback && g.presets.included.includes(id) && !g.master?.mute && (g.master?.level ?? 0) > 0) record(this.launchRoot(id, recallCaller(caller, guard?.playbacks?.[group]), group));
          }
        }
        if (hold ? hold.direct : !(legacyMasters && this.playback.owners.isRoot(id))) record(this.go(id, recallCaller(caller, guard?.direct)));
        // held by faders only, and none of them up any more: said, not dropped in silence
        if (hold && !launched) skipped.push(`${id} (${say("aucun fader levé ne le tient", "no raised fader holds it")})`);
      } catch (e) {
        skipped.push(`${id} (${e instanceof Error ? e.message : String(e)})`);
      }
    }
    return skipped;
  }

  heldBy(id: string): string[] {
    return this.playback.owners.heldBy(id).map((hold) => hold.parent);
  }

  collision(id: string): string | undefined {
    const parents = this.playback.owners.heldBy(id);
    const winner = parents.at(-1);
    if (!winner) return undefined;
    const others = parents.filter((hold) => !samePlayback(hold.settings, winner.settings));
    if (!others.length) return undefined;
    const name = (key: string) => this.looks.get(key)?.name || key;
    const names = others.map((hold) => name(hold.parent)).join(", ");
    return say(
      `Sous-look « ${name(id)} » : « ${name(winner.parent)} » pilote le tempo et les fondus. Réglages différents : ${names}.`,
      `Sub-look “${name(id)}”: “${name(winner.parent)}” controls its tempo and fades. Different settings: ${names}.`,
    );
  }

  private walk(caller: LaunchCaller, now = this.now(), beats = this.tempo.state().beats): LaunchWalk {
    return { now, beats, caller, released: new Set(), started: new Set(), skipped: [], touched: new Set() };
  }

  private blocked(look: Look, caller: LaunchCaller): string | undefined {
    if ((automaticLaunch(caller) || caller.safeOnly) && look.manualOnly) return say(`« ${look.name} » est en manuel seulement`, `“${look.name}” is manual only`);
    if (caller.safeOnly && look.danger) return say(`« ${look.name} » est réservé à la main (danger)`, `“${look.name}” is for a human hand (danger)`);
    return undefined;
  }

  private launchable(id: string, caller: LaunchCaller): Look {
    const look = this.looks.get(id);
    if (!look) throw new Error(say(`look inconnu : ${id}`, `unknown look: ${id}`));
    const reason = this.blocked(look, caller);
    if (reason) throw new Error(reason);
    return look;
  }

  /** Authority follows actual roots through active edges. A winning tempo does not cancel a still-held
   * manual permission, and a departing hand cannot leave a manual-only grandchild running for an automation. */
  private authorities(a: ActiveLook, seen = new Set<string>()): Set<LaunchCaller> {
    const callers = new Set(this.playback.owners.rootCallers(a.look.id));
    if (seen.has(a.look.id)) return callers;
    seen.add(a.look.id);
    for (const hold of this.playback.owners.heldBy(a.look.id)) {
      const parent = this.active.get(hold.parent);
      if (parent) for (const caller of this.authorities(parent, seen)) callers.add(caller);
    }
    seen.delete(a.look.id);
    for (const caller of callers) if (this.blocked(a.look, caller)) callers.delete(caller);
    return callers;
  }

  /** Starts one root. A direct trigger also pins a look that already plays under a parent. */
  go(lookId: string, caller: boolean | LaunchCaller = false): LookLaunch {
    return this.launchRoot(lookId, typeof caller === "boolean" ? { auto: caller } : caller);
  }

  private launchRoot(id: string, caller: LaunchCaller, playbackGroup?: string): LookLaunch {
    this.onAuditionInvalidated?.();
    const look = this.launchable(id, caller);
    // the rules are checked once, with the launch that begins a chain: the looks it hands over to are checked now, not when
    // they come — one that was not in the chain then (« Ensuite » changed while playing) is checked when it comes (T59)
    let chain = caller.chain;
    if (!chain?.checked.has(id)) {
      // a recall or a resume puts back what played: a later look of the chain never keeps this one off, it is checked at its turn
      const followers = this.replaying ? [] : chainFollowers(look, (other) => this.looks.get(other)).flatMap((other) => this.looks.get(other) ?? []);
      // nobody is there to answer for a look that comes on its own: the confirmation given at the start does not cover it
      const asking = chain ? { ...caller, confirm: false } : caller;
      for (const checked of [look, ...followers]) {
        // a look coming by a hand-over that nothing checked at the start (a recall, « Ensuite » changed) is checked now
        if ((caller.checkRules && !chain?.checked.has(checked.id)) || (chain && !chain.checked.has(checked.id)) || checked.subLooks?.length) this.checkLaunchRules(checked.id, asking, undefined, checked === look ? undefined : checked.name);
      }
      if (chain || followers.length) chain = { from: chain?.from ?? [], checked: new Set([...(chain?.checked ?? []), id, ...followers.map((f) => f.id)]) };
    }
    const walk = this.walk(chain ? { ...caller, chain } : caller);
    walk.root = { id, playbackGroup };
    const started = this.launch(look, walk, []);
    this.retryBlocked(walk, [id]);
    const result: LookLaunch = { started, released: Array.from(walk.released) };
    if (look.subLooks?.length) {
      result.subLooks = { started: Array.from(walk.started), skipped: walk.skipped };
      for (const link of look.subLooks) walk.touched.add(link.look);
    }
    const warnings = Array.from(walk.touched, (child) => this.collision(child)).filter((warning) => warning !== undefined);
    if (warnings.length) result.warnings = warnings;
    return result;
  }

  private checkLaunchRules(id: string, caller: LaunchCaller, check?: LaunchCheck, follower?: string): void {
    const bounds = this.launchBounds(id, caller, check);
    const named = (list: typeof bounds) => list.map((b) => `${b.rule.name || b.rule.id} (${Array.from(new Set(b.clamps.map((c) => c.fixture))).join(", ")})`).join(" ; ");
    const rejected = bounds.filter((b) => b.rule.onViolation === "reject");
    if (rejected.length) throw new CommandError("failed", say(`look refusé : la règle ${named(rejected)} ${follower ? `bornerait « ${follower} », qui le suit` : "le bornerait"}`, `look refused: rule ${named(rejected)} would bound ${follower ? `“${follower}”, which follows it` : "it"}`), { rules: rejected.map((b) => b.rule.id) });
    const asking = bounds.filter((b) => b.rule.onViolation === "confirm");
    if (asking.length && !caller.confirm) {
      // a hand-over comes on its own: nobody is there to be asked
      const canAnswer = !caller.chain && caller.origin !== undefined && ANSWERING_ORIGINS.includes(caller.origin);
      throw new CommandError("failed", canAnswer
        ? say(`la règle ${named(asking)} bornerait ${follower ? `« ${follower} », qui suit ce look` : "ce look"} : le lancer quand même ?`, `rule ${named(asking)} would bound ${follower ? `“${follower}”, which follows this look` : "this look"}: launch it anyway?`)
        : say(`look non lancé : la règle ${named(asking)} demande une confirmation`, `look not launched: rule ${named(asking)} asks for a confirmation`),
      { confirm: canAnswer, rules: asking.map((b) => b.rule.id) });
    }
  }

  /** Install the incoming player and adopt its children before releasing the outgoing parents' holds. */
  private launch(look: Look, walk: LaunchWalk, ancestors: string[], link?: SubLook): boolean {
    const id = look.id;
    const parentId = ancestors.at(-1);
    const parent = parentId === undefined ? undefined : this.active.get(parentId);
    const settings = playbackSettings(look, parent?.settings, link);
    const path = ancestors.concat(id);
    const groups = this.alone ? [] : this.groups.list().filter((g) => g.exclusive && g.members.looks.includes(id));
    if (groups.some((g) => ancestors.some((p) => g.members.looks.includes(p)))) {
      throw new Error(say(`groupe exclusif commun à un parent et son sous-look : ${path.join(" → ")}`, `parent and sub-look in the same exclusive group: ${path.join(" → ")}`));
    }
    const { now, beats } = walk;
    const existing = this.active.get(id);
    const leaving = new Map<string, ActiveLook>();
    for (const g of groups) for (const other of g.members.looks) {
      const active = this.active.get(other);
      if (active && other !== id) leaving.set(other, active);
    }
    const outgoing = Array.from(leaving.values());
    const releasePeers = (cross: boolean) => {
      for (const [other, out] of leaving) {
        this.active.delete(other);
        walk.released.add(other);
        if (!cross) this.leaveActive(out, now);
      }
    };
    const resume = existing ? undefined : this.queueOf(id, now);
    const again = resume && this.resumable(resume, look) ? resume : undefined;
    const from = again?.weight ?? 0;
    const crossfade = (leaving.size > 0 || from > 0 || Boolean(link)) && settings.entryFade > 0;
    const leftIn = new Set<string>();
    for (const [key, c] of this.crossfades) if (c.outgoing.some((o) => o.look.id === id)) leftIn.add(key);
    const beside = Array.from(this.crossfades).find(([key, c]) => key !== id && !this.active.has(key) && c.outgoing.length > 1 && c.outgoing.some((o) => o.look.id === id))?.[0] ?? this.releasing.get(id)?.shared;

    // A broken child must never evict a sibling or acquire a hold. Build before changing any live state.
    let a = existing;
    if (!a) {
      const parked = this.playback.parked.get(id);
      const reuse = again && link?.restart !== "restart";
      let player: LookPlayer;
      try {
        player = reuse ? again.player : this.build(look, !crossfade, settings.entryFade);
      } catch (error) {
        // An ordinary direct trigger releases its radio peers even if it cannot build (T2). A
        // failed adoption, in contrast, leaves every live sibling and its own queues untouched.
        if (!link) {
          this.releasing.delete(id);
          this.leaveCrossfades(id);
          releasePeers(false);
          for (const out of outgoing) this.forgetPlaying(out, walk);
        }
        throw error;
      }
      if (!reuse) {
        player.start(now, beats);
        if (link?.restart === "continue" && parked && this.resumable(parked, look)) player.resumeClock(parked.player, now, beats);
      }
      player.retime(now, beats, settings.tempo, settings.entryFade);
      const rank = from > 0 && again ? this.launchOrder.get(again.player) : undefined;
      const order = ++this.launches;
      a = { look, player, settings, order: this.recalling?.get(id)?.order ?? order, priority: order, wasHeld: Boolean(link), caller: walk.caller, blockedLinks: new Set(), chainFrom: this.chainClocks(look, player, now, beats) };
      this.launchOrder.set(player, this.recalledRanks?.get(id) ?? order);
      this.active.set(id, a);
      this.playback.parked.delete(id);
      this.releasing.delete(id);
      this.leaveCrossfades(id);
      if (crossfade) {
        const apart = outgoing.length > 0 && !outgoing.some((out) => leftIn.has(out.look.id));
        this.beginCrossfade(a, outgoing, now, from, rank === undefined ? undefined : { rank, apart });
        if (beside !== undefined && !outgoing.length && this.crossfades.has(beside)) this.sharedSheet.set(id, beside);
      }
      if (link) walk.started.add(id);
    }
    releasePeers(!existing && crossfade);
    if (!link && walk.root?.id === id) {
      a.chainFailed = undefined; // asked for again: its hand-over is tried again (T59)
      if (walk.root.playbackGroup === undefined) this.playback.owners.holdDirect(id, walk.caller);
      else this.playback.owners.holdPlayback(id, walk.root.playbackGroup, walk.caller);
      if (existing) this.refreshHeld(a, walk, path);
    }

    if (link && parent) {
      const first = !this.heldBy(id).length;
      this.playback.owners.hold(id, { parent: parent.look.id, caller: walk.caller, order: parent.order, priority: parent.priority, settings });
      a.wasHeld = true;
      if (existing && first && link.restart === "restart") this.restartKeepingCount(a, now, beats);
      this.refreshHeld(a, walk, path);
      walk.touched.add(id);
    }
    if (!existing) this.adoptLinks(a, walk, path);
    for (const out of outgoing) this.forgetPlaying(out, walk);
    if (!existing || (!link && walk.root?.playbackGroup === undefined)) this.colours.releaseUnder(look);
    return !existing;
  }

  /** Re-evaluate inherited settings down existing holds only. Editing or switching a winner never relaunches a child. */
  private refreshHeld(a: ActiveLook, walk: LaunchWalk, path: string[]): void {
    const parents = this.playback.owners.heldBy(a.look.id);
    const winner = parents.at(-1);
    const settings = winner?.settings ?? playbackSettings(a.look);
    const caller = winner?.caller ?? this.playback.owners.rootCallers(a.look.id).at(-1) ?? a.caller;
    const priority = Math.max(this.launchOrder.get(a.player) ?? a.order, ...parents.map((hold) => hold.priority + 0.125));
    a.caller = caller;
    a.player.retime(walk.now, walk.beats, settings.tempo, settings.entryFade);
    const cross = this.crossfades.get(a.look.id);
    if (cross && cross.tIn !== settings.entryFade) {
      const progress = cross.tIn > 0 ? Math.min(1, Math.max(0, (walk.now - cross.t0) / (cross.tIn * 1000))) : 1;
      cross.t0 = walk.now - progress * settings.entryFade * 1000;
      cross.tIn = settings.entryFade;
    }
    a.settings = settings;
    a.priority = priority;
    const authorities = this.authorities(a);
    for (const link of a.look.subLooks ?? []) {
      const child = this.active.get(link.look);
      if (!child || path.includes(link.look) || !this.heldBy(link.look).includes(a.look.id)) continue;
      const allowed = Array.from(authorities).filter((authority) => !this.blocked(child.look, authority));
      if (!allowed.length) {
        a.blockedLinks.add(link.look);
        this.unhold(a.look.id, link.look, walk);
        continue;
      }
      const source = allowed.includes(caller) ? caller : allowed.at(-1)!;
      this.playback.owners.hold(link.look, { parent: a.look.id, caller: source, order: a.order, priority, settings: playbackSettings(child.look, settings, link) });
      walk.touched.add(link.look);
      this.refreshHeld(child, walk, path.concat(link.look));
    }
  }

  /** Breadth-first through actual holds accessible to this caller. A diamond visits a parent by its
   * shortest path, leaving the full nesting budget for its blocked edges. Manual stops have no pending edge. */
  private *retryableParents(caller: LaunchCaller, rootPath: string[]): Generator<{ parent: ActiveLook; path: string[] }> {
    if (this.recalling) return; // even a hand recalling a snapshot first gets exactly the captured edges
    const paths = [rootPath];
    const seen = new Set(rootPath);
    for (const path of paths) {
      if (path.length > MAX_SUB_LOOK_DEPTH) continue;
      const parent = this.active.get(path[path.length - 1]!);
      if (!parent) continue;
      if (Array.from(parent.blockedLinks).some((id) => {
        const target = this.looks.get(id);
        return target && !this.blocked(target, caller);
      })) yield { parent, path };
      for (const link of parent.look.subLooks ?? []) {
        const child = this.active.get(link.look);
        if (!child || seen.has(link.look) || !this.heldBy(link.look).includes(parent.look.id) || this.blocked(child.look, caller)) continue;
        seen.add(link.look);
        paths.push(path.concat(link.look));
      }
    }
  }

  private retryBlocked(walk: LaunchWalk, path: string[]): void {
    for (const node of this.retryableParents(walk.caller, path)) this.adoptLinks(node.parent, walk, node.path, true);
  }

  private adoptLinks(parent: ActiveLook, walk: LaunchWalk, path: string[], blockedOnly = false): Set<string> {
    const adopted = new Set<string>();
    for (const link of parent.look.subLooks ?? []) {
      const id = link.look;
      if (blockedOnly && !parent.blockedLinks.has(id)) continue;
      if (this.recalling && !this.recalling.get(parent.look.id)?.children.has(id)) {
        if (this.recalling.get(parent.look.id)?.blocked.has(id)) parent.blockedLinks.add(id);
        continue;
      }
      if (blockedOnly) {
        const target = this.looks.get(id);
        if (!target || this.blocked(target, walk.caller)) continue;
      }
      try {
        if (path.length > MAX_SUB_LOOK_DEPTH || path.includes(id)) {
          throw new Error(subLookIssueMessage({ kind: path.includes(id) ? "cycle" : "depth", parent: parent.look.id, path: path.concat(id) }));
        }
        const target = this.looks.get(id);
        if (target && this.blocked(target, walk.caller)) parent.blockedLinks.add(id);
        const child = this.launchable(id, walk.caller);
        if (walk.recheckLinks) this.checkLaunchRules(id, { ...walk.caller, confirm: false }, { ancestors: path, link });
        this.launch(child, walk, path, link);
        adopted.add(id);
        parent.blockedLinks.delete(id);
      } catch (e) {
        walk.skipped.push({ id, reason: e instanceof Error ? e.message : String(e) });
      }
    }
    return adopted;
  }

  private unhold(parent: string, child: string, walk: LaunchWalk): void {
    if (!this.playback.owners.release(child, parent)) return;
    const a = this.active.get(child);
    if (!a) return;
    if (this.playback.owners.isRoot(child) || this.heldBy(child).length) {
      this.refreshHeld(a, walk, [child]);
      return;
    }
    // No winner remains: the last parent's exit time and clock stay with the fading player.
    this.active.delete(child);
    this.leaveActive(a, walk.now);
    this.forgetPlaying(a, walk);
  }

  private forgetPlaying(a: ActiveLook, walk: LaunchWalk): void {
    if (this.active.has(a.look.id)) return;
    this.playback.owners.forget(a.look.id);
    if (a.wasHeld) this.playback.parked.set(a.look.id, { look: a.look, player: a.player, rev: this.lookRev(a.look) });
    for (const link of a.look.subLooks ?? []) this.unhold(a.look.id, link.look, walk);
  }

  /**
   * Applies a colour by hand to fixtures (T41, the manual colour layer): it replaces the colour the looks paint there,
   * at the brightness they paint it, fading from what showed (`fadeMs`) — until releaseColours, the Panic or a new look
   * on them. `hex` null releases. Returns the fixtures it changed.
   */
  setColour(fixtures: readonly string[], hex: string | null, fadeMs: number = MANUAL_COLOUR_FADE_MS): string[] {
    this.onAuditionInvalidated?.();
    return this.colours.set(fixtures, hex, fadeMs);
  }

  /** Gives the looks their colour back on these fixtures (every fixture holding one when none is given), fading. */
  releaseColours(fixtures?: Iterable<string>, fadeMs: number = MANUAL_COLOUR_FADE_MS): string[] {
    return this.colours.release(fixtures, fadeMs);
  }

  /** Drops every manual colour at once (the Panic: safety first, no fade). */
  clearColours(): string[] {
    return this.colours.clear();
  }

  /** Whether a look playing (or still fading out) paints a fixture (review 2, I-2): a colour applied by hand shows only where a look lights it (decision C1). */
  paintedByLooks(fixture: string): boolean {
    return this.colours.paintedByLooks(fixture);
  }

  /**
   * The looks playing now that light each fixture: by painting it, or by writing its dimmer or a colour component.
   * Computed once per call of a command (look.list asks it for every look). `classOf` reads a raw channel's class.
   */
  lightingIndex(classOf: (target: { fixture: string; offset: number }) => RawClass): Map<string, Set<string>> {
    const index = new Map<string, Set<string>>();
    const now = this.now();
    const beats = this.tempo.state().beats;
    for (const { look, player } of this.active.values()) {
      // the fixtures the look really paints on this frame (the path of paintingLooks): a canvas cell it leaves empty lights nothing
      const lit = new Set<string>();
      if (look.technique.kind !== "aucune") {
        try {
          const own = emptyFrame();
          this.venue.paintCanvas(own, look.canvas, player.render(now, beats));
          for (const [f, sheet] of own.colors) if (sheet.size) lit.add(f);
        } catch {
          // an unknown canvas paints nothing
        }
        for (const f of this.excludedFrom(look)) lit.delete(f);
        // a fixture it turns off is not lit by it (look.fixtureColour « off »)
        for (const [f, choice] of Object.entries(look.fixtureColour ?? {})) if (choice === "off") lit.delete(f);
      }
      // a look staying dark without a colour (dimmerAlone « dark »): its raw dimmer is no light, its colours are; the raw
      // writes its colour choices take out are none
      const skipped = this.rawSkipped(look, this.rawRowNow(look, player));
      for (const [k, t] of (look.channels?.targets ?? []).entries()) {
        if (skipped?.has(k)) continue;
        const c = classOf(t);
        if (c === "colour" || (c === "dimmer" && look.dimmerAlone !== "dark")) lit.add(t.fixture);
      }
      for (const f of lit) index.set(f, (index.get(f) ?? new Set()).add(look.id));
    }
    return index;
  }

  /**
   * Whether another look playing now lights a fixture the partial look `look` writes to (its raw channels, the heads it
   * moves: the canvas's moving heads, or its group's): see `lightingIndex`. A partial look launched alone with nothing
   * of the kind leaves its fixtures dark (docs/specs/ui-dashboards.md, « Looks partiels »).
   */
  litByOthers(look: Look, index: ReadonlyMap<string, ReadonlySet<string>>): boolean {
    const mine = new Set((look.channels?.targets ?? []).map((t) => t.fixture));
    if (look.move && look.move.enabled !== false) {
      try {
        const movers = new Set(this.motion.movingHeads());
        const moved = look.move.group ? this.fixturesOf(look.move.group) : new Set(this.venue.cellTargets(look.canvas).flat().map((t) => t.fixture));
        for (const f of moved) if (movers.has(f)) mine.add(f);
      } catch {
        // an unknown canvas or group moves nothing
      }
    }
    return [...mine].some((f) => [...(index.get(f) ?? [])].some((id) => id !== look.id));
  }

  /** A test source must not replace an existing look, fader or manual colour on the fixture.
   * Include fading, held and parked snapshots, whose channel targets can differ from the library. */
  auditionLightFactor(fixture: string): number | undefined {
    if (this.manualColour(fixture) || this.faders.list().some(f => f.channels.some(c => c.fixture === fixture))) return undefined;
    const uses = ({ look }: { look: Look }) => look.channels?.targets.some(t => t.fixture === fixture) || this.colours.fixturesPainted(look).has(fixture);
    for (const entries of [this.active, this.releasing, this.playback.parked]) {
      for (const entry of entries.values()) if (uses(entry)) return undefined;
    }
    for (const fade of this.crossfades.values()) if (fade.outgoing.some(uses)) return undefined;
    return this.intensityOf(fixture);
  }

  /** The colour a fixture holds by hand (`#rrggbb`), if any (a release fading out holds none). */
  manualColour(fixture: string): string | undefined {
    return this.colours.colourOf(fixture);
  }

  /**
   * What a look that starts again still has on stage, to resume from: the weight it is at now — the queues
   * it leaves through add up (a crossfade tail, a fading copy), bounded to [0, 1] — and the player of the
   * brightest of them. Nothing when it no longer leaves anywhere.
   */
  private queueOf(lookId: string, now: number): { weight: number; look: Look; player: LookPlayer; rev: number } | undefined {
    let weight = 0;
    let brightest: { weight: number; look: Look; player: LookPlayer; rev: number } | undefined;
    const add = (w: number, look: Look, player: LookPlayer, rev: number): void => {
      weight += w;
      if (w > (brightest?.weight ?? 0)) brightest = { weight: w, look, player, rev };
    };
    for (const c of this.crossfades.values()) for (const o of c.outgoing) if (o.look.id === lookId) add(this.outWeight(o, now), o.look, o.player, o.rev);
    const r = this.releasing.get(lookId);
    if (r) add(r.exitFade > 0 ? 1 - ease(Math.min(1, Math.max(0, (now - r.stopTime) / 1000) / r.exitFade)) : 0, r.look, r.player, r.rev);
    return brightest && { weight: Math.min(1, Math.max(0, weight)), look: brightest.look, player: brightest.player, rev: brightest.rev };
  }

  /** Whether the queued copy still paints what `look` paints now: same definition (a no-op save stores another object) and same palette. */
  private resumable(resume: { look: Look; rev: number }, look: Look): boolean {
    if (resume.rev !== this.lookRev(look)) return false;
    return resume.look === look || played(resume.look) === played(look);
  }

  /** The revision of the palette `look` uses (0 when it uses none). */
  private lookRev(look: Look): number {
    return (look.palette && this.paletteRevs.get(look.palette)) || 0;
  }

  stop(lookId: string): boolean {
    const a = this.active.get(lookId);
    if (!a) return false;
    this.active.delete(lookId);
    const walk = this.walk(a.caller);
    this.leaveActive(a, walk.now);
    this.forgetPlaying(a, walk);
    return true;
  }

  /** The looks playing in this one's place through its hand-overs: the direct holds that came from it (T59). */
  private successors(lookId: string): [string, LaunchCaller][] {
    return Array.from(this.playback.owners.direct).filter(([id, caller]) => id !== lookId && caller.chain?.from.includes(lookId));
  }

  /** Whether the button that starts this look still has something playing: the look, or what took its place (T59). */
  isPlayingFor(lookId: string): boolean {
    return this.active.has(lookId) || this.successors(lookId).length > 0;
  }

  /**
   * `look.stop`: the look, and whatever took its place — letting go of the button that began a chain ends what plays in
   * its stead, even when the look was started again meanwhile (T59). A look asked for by itself is no one's successor.
   */
  release(lookId: string): boolean {
    let released = false;
    for (const [id, caller] of this.successors(lookId)) {
      this.playback.owners.releaseDirect(id);
      this.settle(id, caller);
      released = true;
    }
    return this.stop(lookId) || released;
  }

  /**
   * An active look that is released or stopped leaves: over its exit fade, or at once without one. A look that was
   * itself coming in through a crossfade leaves from the weight it had, and the looks that were leaving under it keep
   * leaving on the same sheet: nothing jumps.
   */
  private leaveActive(a: ActiveLook, now: number): void {
    const crossfade = this.crossfades.get(a.look.id);
    if (!crossfade) {
      const shared = this.sharedSheet.get(a.look.id);
      this.sharedSheet.delete(a.look.id);
      this.startFadeOut(a, now, shared);
      return;
    }
    this.crossfades.delete(a.look.id);
    const outgoing = [...crossfade.outgoing];
    if (a.settings.exitFade > 0) {
      const start = this.inWeight(crossfade, now);
      const left = this.leftOf(crossfade, start, a.look.id);
      outgoing.push({ look: a.look, player: a.player, priority: a.priority, start, t: now, dur: a.settings.exitFade, rev: this.lookRev(a.look), ...(left ? { left } : {}) });
    }
    const key = this.orphanKey();
    this.moveSheet(a.look.id, key);
    if (outgoing.length) this.crossfades.set(key, { t0: now, tIn: 0, from: 0, outgoing });
  }

  /**
   * A look leaves (stopped, or released by another) while it was coming back (Crossfade.rank): the share of the weight
   * it leaves from (`start`) that still lay at the rank it had before stays there as it fades, on a fixture with tracks.
   */
  private leftOf(crossfade: Crossfade, start: number, lookId: string): Leaving["left"] {
    if (crossfade.rank === undefined || start <= 0 || crossfade.from >= 1) return undefined;
    const under = (crossfade.from * (1 - start)) / (1 - crossfade.from) / start;
    return under > 0 ? { rank: crossfade.rank, share: Math.min(1, under), ...(crossfade.apart ? { sheet: `was:${lookId}` } : {}) } : undefined;
  }

  private orphanKey(): string {
    return `\0${++this.orphans}`;
  }

  /** The incoming look of a crossfade is gone: what was leaving under it goes on leaving. */
  private orphan(lookId: string): void {
    const crossfade = this.crossfades.get(lookId);
    if (!crossfade) return;
    this.crossfades.delete(lookId);
    const key = this.orphanKey();
    this.moveSheet(lookId, key);
    if (crossfade.outgoing.length) this.crossfades.set(key, crossfade);
  }

  /** The weight of a look coming in through a crossfade: `from` → 1 over its entry fade (smoothstep, like the entry fade); 1 at once when it has none. */
  private inWeight(c: Crossfade, now: number): number {
    if (c.tIn <= 0) return 1;
    const from = Math.min(1, Math.max(0, c.from));
    return Math.min(1, from + (1 - from) * ease(Math.min(1, Math.max(0, (now - c.t0) / 1000) / c.tIn)));
  }

  /** The weight of a look leaving through a crossfade: `start` → 0. */
  private outWeight(o: Leaving, now: number): number {
    return o.start * (1 - ease(Math.min(1, Math.max(0, (now - o.t) / 1000) / o.dur)));
  }

  /**
   * `look` has just started over the `leaving` looks it released, from the weight `from` it already had when
   * it starts again. Each leaves over its own exit fade, or over the entry fade of the incoming look when it
   * has none. A leaving look that was itself coming in leaves from the weight it had, and what was leaving
   * under it keeps going, from the weight it has now. `back`: it starts again while it was leaving — the rank it had
   * and whether what it still had keeps a sheet of its own (Crossfade.rank, Crossfade.apart; fixtures with tracks).
   */
  private beginCrossfade(incoming: ActiveLook, leaving: ActiveLook[], now: number, from: number, back?: { rank: number; apart: boolean }): void {
    const { look, settings } = incoming;
    const outgoing: Leaving[] = [];
    this.sharedSheet.delete(look.id);
    for (const l of leaving) {
      const was = this.crossfades.get(l.look.id);
      if (was) {
        this.crossfades.delete(l.look.id);
        this.moveSheet(l.look.id, look.id);
        for (const o of was.outgoing) outgoing.push({ ...o, start: this.outWeight(o, now), t: now, dur: Math.max(0.05, o.dur - (now - o.t) / 1000) });
      }
      const exit = l.settings.exitFade;
      const start = was ? this.inWeight(was, now) : 1;
      const left = was ? this.leftOf(was, start, l.look.id) : undefined;
      outgoing.push({ look: l.look, player: l.player, priority: l.priority, start, t: now, dur: exit > 0 ? exit : settings.entryFade, rev: this.lookRev(l.look), ...(left ? { left } : {}) });
    }
    this.crossfades.set(look.id, { t0: now, tIn: settings.entryFade, from: Math.min(1, Math.max(0, from)), outgoing, ...back });
  }

  /** A crossfade goes on under another key: the sheet it shared on the fixtures with tracks follows it. */
  private moveSheet(from: string, to: string): void {
    const shared = this.sharedSheet.get(from);
    this.sharedSheet.delete(from);
    if (shared !== undefined && shared !== to) this.sharedSheet.set(to, shared);
  }

  /** The sheet of a crossfade on the fixtures with tracks: its own, or the one it shares (sharedSheet). */
  private trackSheet(key: string): string {
    let k = key;
    // a shared sheet may itself share another's (a tail moved under a new key); bounded, so that a cycle cannot hang the frame
    for (let i = 0; i < 8; i++) {
      const next = this.sharedSheet.get(k);
      if (next === undefined) break;
      k = next;
    }
    return `x:${k}`;
  }

  /**
   * A look that starts again (its queues read first by `go`, to resume from: this only lets them go) or is
   * deleted (its queue must fall) no longer leaves under another one.
   */
  private leaveCrossfades(lookId: string): void {
    for (const c of this.crossfades.values()) c.outgoing = c.outgoing.filter((o) => o.look.id !== lookId);
  }

  /** Moves a stopped look into the `releasing` fade-out, when its exitFade > 0. */
  private startFadeOut({ look, player, settings, priority }: ActiveLook, stopTime: number, shared?: string): void {
    const exitFade = settings.exitFade;
    if (exitFade <= 0) return;
    // Drop any earlier fading copy of the same look.
    this.releasing.delete(look.id);
    this.releasing.set(look.id, { look, player, priority, stopTime, exitFade, rev: this.lookRev(look), ...(shared === undefined ? {} : { shared }) });
  }

  /** Forgets a look at once, fading copy included (it is being deleted). */
  drop(lookId: string): void {
    const active = this.active.get(lookId);
    this.active.delete(lookId);
    if (active) this.forgetPlaying(active, this.walk(active.caller));
    this.playback.parked.delete(lookId);
    this.releasing.delete(lookId);
    this.orphan(lookId);
    this.leaveCrossfades(lookId);
  }

  stopAll(): string[] {
    const ids = [...this.active.keys()];
    this.playback = new Playback();
    return ids;
  }

  /** Forgets everything live (looks, flashes, manual positions, program): another show opens. */
  resetLive(): void {
    this.onAuditionInvalidated?.();
    this.playback = new Playback();
    this.flashes.clear();
    this.flashHolders.clear();
    this.colours.reset();
    // the layer starts afresh; what was sent is kept, so that the heads glide from where they are
    this.motion.resetLive();
    this.activeProgram = undefined;
    this.resets.clear();
    this.identification = undefined;
    this.atRest.clear();
  }

  /** Rebuild a playing definition as another launch, keeping the holders and resynchronising its own children. */
  private rebuild(look: Look, previous: ActiveLook, walk: LaunchWalk): ActiveLook {
    const id = look.id;
    const owners = this.playback.owners.heldBy(id);
    for (const hold of owners) {
      const parent = this.active.get(hold.parent);
      const link = parent?.look.subLooks?.find((l) => l.look === id);
      if (parent && link) this.playback.owners.hold(id, { ...hold, settings: playbackSettings(look, parent.settings, link) });
    }
    const settings = this.playback.owners.heldBy(id).at(-1)?.settings ?? playbackSettings(look);
    const player = this.build(look, !this.crossfades.has(id), settings.entryFade);
    player.start(walk.now, walk.beats);
    player.retime(walk.now, walk.beats, settings.tempo, settings.entryFade);
    const rank = ++this.launches;
    this.launchOrder.set(player, rank);
    const next = { ...previous, look, player, settings, order: rank, priority: Math.max(rank, ...owners.map((h) => h.priority + 0.125)), chainFrom: this.chainClocks(look, player, walk.now, walk.beats), chainFailed: undefined };
    this.active.delete(id);
    this.active.set(id, next);
    return next;
  }

  /** A player sent back to its first step: what its hand-over has already counted stays counted (T59). */
  private restartKeepingCount(a: ActiveLook, now: number, beats: number): void {
    const before = this.chainClocks(a.look, a.player, now, beats);
    a.player.restartClock(now, beats);
    const after = this.chainClocks(a.look, a.player, now, beats);
    a.chainFrom = { ...a.chainFrom, steps: a.chainFrom.steps + after.steps - before.steps, move: a.chainFrom.move + after.move - before.move };
  }

  /** The clocks a look's hand-over counts from. */
  private chainClocks(look: Look, player: LookPlayer, now: number, beats: number): ChainClocks {
    return { ms: now, beats, steps: player.position(now, beats), move: look.move ? player.position(now, beats, look.move.every) : 0 };
  }

  /**
   * Hands over the looks that have played long enough (T59), on a real frame only: the next look takes the place as a
   * direct launch would, under the caller that holds this one by hand or by command. One hop per look and frame. A look a
   * parent or a playback fader holds is theirs to end: its count still runs, and it hands over once they let go. A
   * hand-over that cannot happen leaves the look playing.
   */
  private advanceChains(now: number, beats: number): void {
    for (const a of [...this.active.values()]) {
      const then = a.look.then;
      const id = a.look.id;
      if (!then || then.look === id || a.chainFailed !== undefined || this.active.get(id) !== a) continue;
      if (this.heldBy(id).length || this.playback.owners.playbackGroups(id).length || this.raisedByFader(id)) continue;
      const at = this.chainClocks(a.look, a.player, now, beats);
      if (!chainDue(a.look, a.player.steps.length, a.chainFrom, at)) continue;
      try {
        // a next look that cannot be built must not take the place of this one: in an exclusive group, launching it would release this look first
        const next = this.looks.get(then.look);
        if (next && !this.active.has(next.id)) this.build(next);
        const held = this.playback.owners.direct.get(id) ?? a.caller;
        const chain = { from: [...(held.chain?.from ?? []), id], checked: held.chain?.checked ?? new Set([id]) };
        const caller = { ...held, chain };
        const panic = this.beforePanic;
        const untouched = panic?.after !== undefined && panic.after === this.stateKey(panic.blackout);
        const launched = this.launchRoot(then.look, caller);
        // not in the next look's exclusive group: it leaves on its own exit fade, unless the next look holds it as a sub-look
        if (this.active.get(id) === a) {
          this.playback.owners.releaseDirect(id);
          this.settle(id, caller);
        }
        // a hand-over is no one's doing: a Panic repeated after it still undoes to the state before the first
        if (panic && untouched) panic.after = this.stateKey(panic.blackout);
        this.onHandOver?.(id, then.look, launched.subLooks?.skipped ?? []);
      } catch (error) {
        a.chainFailed = say(`enchaînement de « ${a.look.name} » impossible : ${(error as Error).message}`, `hand-over from “${a.look.name}” failed: ${(error as Error).message}`);
      }
    }
  }

  /** Whether a playback fader that is up counts this look among its own, even when the look was launched by hand. */
  private raisedByFader(lookId: string): boolean {
    return this.groups.list().some((g) => g.playback && g.presets.included.includes(lookId) && !g.master?.mute && (g.master?.level ?? 0) > 0);
  }

  private restart(lookId: string): void {
    const previous = this.active.get(lookId);
    if (!previous) return;
    const look = this.looks.get(lookId);
    if (look) {
      try {
        // A child edited while playing still obeys the caller that sustains it. Recheck newly added
        // links separately: a broken or restricted child cannot displace its good siblings.
        const walk = this.walk(previous.caller);
        walk.recheckLinks = true;
        if (previous.wasHeld) {
          for (const owner of this.playback.owners.heldBy(lookId)) {
            if (this.blocked(look, owner.caller)) this.playback.owners.release(lookId, owner.parent);
          }
          const remaining = this.playback.owners.heldBy(lookId).at(-1);
          if (!remaining && !this.playback.owners.isRoot(lookId)) { this.drop(lookId); return; }
          walk.caller = remaining?.caller ?? this.playback.owners.rootCallers(lookId).at(-1) ?? previous.caller;
          this.launchable(lookId, walk.caller);
          this.checkLaunchRules(lookId, { ...walk.caller, confirm: false }, { rebuild: true });
        }
        const a = this.rebuild(look, previous, walk);
        a.caller = walk.caller;
        const adopted = this.adoptLinks(a, walk, [lookId]);
        this.retryBlocked(walk, [lookId]);
        for (const link of previous.look.subLooks ?? []) if (!adopted.has(link.look)) this.unhold(lookId, link.look, walk);
        if (walk.skipped.length) this.lastErrors = walk.skipped.map((skip) => skip.reason);
        return;
      } catch (err) {
        this.lastErrors = [(err as Error).message];
      }
    }
    this.drop(lookId);
  }

  setFlash(groupId: string, on: boolean, holder?: string): void {
    if (!this.groups.get(groupId)) throw new Error(say(`groupe inconnu : ${groupId}`, `unknown group: ${groupId}`));
    this.onAuditionInvalidated?.();
    if (on) this.flashes.add(groupId);
    else this.flashes.delete(groupId);
    if (on) this.flashHolders.set(groupId, (this.flashHolders.get(groupId) ?? new Set<string>()).add(holder ?? ""));
    else this.flashHolders.delete(groupId);
  }

  /** A connection gone: it holds no flash any more. The groups nothing else holds, to be released. */
  dropFlashHolder(holder: string): string[] {
    return Array.from(this.flashHolders).filter(([, by]) => by.delete(holder) && by.size === 0).map(([group]) => group);
  }

  isFlashing(groupId: string): boolean {
    return this.flashes.has(groupId);
  }

  /** Every held flash dropped (Panic): none is put back by an undo. */
  clearFlashes(): void {
    this.onAuditionInvalidated?.();
    this.flashes.clear();
    this.flashHolders.clear();
  }

  /** Fixtures of a group, including sub-groups and dynamic selector members. */
  fixturesOf(groupId: string, seen = new Set<string>()): Set<string> {
    const out = new Set<string>();
    if (seen.has(groupId)) return out;
    seen.add(groupId);
    const g = this.groups.get(groupId);
    if (!g) return out;
    for (const f of g.members.fixtures) out.add(f);
    if (g.selector) {
      for (const f of this.venue.fixtures.list()) {
        if (g.selector.role && f.role !== g.selector.role) continue;
        if (g.selector.tags && !g.selector.tags.every((t) => f.tags.includes(t))) continue;
        out.add(f.id);
      }
    }
    for (const sub of g.members.groups) for (const f of this.fixturesOf(sub, seen)) out.add(f);
    return out;
  }

  /** A group's own factor (its DCA): master level within its limits; mute = 0; flash = its max. */
  private ownLevel(g: Group): number {
    return dcaLevel(g.master ? { ...g, master: { ...g.master, level: this.masterLevel(g) } } : g, this.flashes.has(g.id));
  }

  /** The level a DCA's master sends now: its level, or on its way there when smoothed. */
  masterLevel(g: Group): number {
    return this.glide.value(`group:${g.id}`, g.master?.level ?? 1, g.master?.smoothing, this.now());
  }

  /** A loss receipt can only restore a level already settled and persisted. */
  faderHasUnstoredLevel(fader: ChannelFader): boolean {
    return this.faders.hasPendingLive(fader.id) ||
      (!!fader.smoothing && !this.glide.settled("fader:" + fader.id, fader.level, this.now()));
  }

  /** The level a channel fader sends now. */
  faderLevel(f: ChannelFader): number {
    return this.glide.value(`fader:${f.id}`, f.level, f.smoothing, this.now());
  }

  /** The faders still gliding to their level, with the level sent (topic light:glide, the ghost bars of the Live). */
  gliding(): { groups: Record<string, number>; faders: Record<string, number>; gm?: number } {
    const out: { groups: Record<string, number>; faders: Record<string, number>; gm?: number } = { groups: {}, faders: {} };
    for (const [key, level] of Object.entries(this.glide.moving(this.now()))) {
      if (key === "gm") out.gm = level;
      else if (key.startsWith("group:")) out.groups[key.slice(6)] = level;
      else if (key.startsWith("fader:")) out.faders[key.slice(6)] = level;
    }
    return out;
  }

  /** The grand master sent now. */
  grandMasterLevel(): number {
    if (this.alone) return 1;
    return this.glide.value("gm", this.settings.grandMaster, this.settings.grandMasterSmoothing, this.now());
  }

  /** Effective factor of a group: its own level × every group above it, each once (a parent reached by two paths is one fader). */
  effectiveLevel(groupId: string, index = this.dcaIndex()): number {
    return index.effective(groupId);
  }

  /**
   * Who doses what now (show/dca.ts): a snapshot of the groups, each DCA counted once. compose() builds
   * one per frame and drops it after; the other callers (dmx.explain, group.list) build one on demand.
   */
  dcaIndex(): DcaIndex {
    return new DcaIndex({ groups: this.alone ? [] : this.groups.list(), isDca: (g) => !!g.master || this.flashes.has(g.id), fixturesOf: (id) => this.fixturesOf(id), own: (g) => this.ownLevel(g) });
  }

  /** The channel faders a frame composes with: none while a look is sampled alone. */
  private liveFaders(): ChannelFader[] {
    return this.alone ? [] : this.faders.list();
  }

  /** What doses each light channel now (show/doses.ts), on a snapshot of the groups: one per frame, or one on demand. */
  doses(index = this.dcaIndex()): Doses {
    return new Doses({ index, faders: this.liveFaders(), groups: this.alone ? [] : this.groups.list(), light: (id) => this.lightOffsets(id), dosesDimmer: (f, o) => this.dosesDimmer(f, o), grandMaster: this.grandMasterLevel() });
  }

  /** The DCAs covering a fixture (docs/specs/groups-masters.md, « Calcul »): holding it directly, by selector or through any sub-group. */
  dcasOf(fixtureId: string, index = this.dcaIndex()): Group[] {
    return index.groups(index.covering(fixtureId));
  }

  /**
   * The light channels of a fixture: its dimmer(s) and the colour components of its heads (accent ones
   * included). Machine channels (a wheel, a macro, a speed), pan/tilt and offsets off the definition are not.
   */
  private lightOffsets(fixtureId: string): LightOffsets | undefined {
    const r = this.venue.resolve(fixtureId);
    if ("error" in r) return undefined;
    const colours = new Set<number>();
    for (const comps of r.heads.values()) for (const off of Object.values(comps)) colours.add(off);
    return { dimmers: r.dimmers, colours, ceilings: r.colourCeil };
  }

  /**
   * The level the groups including a look (`presets.included`) give it on a fixture, on one of its channels when
   * given: those DCAs and every group above them, each once, but those already dosing that channel there — the
   * DCAs covering the fixture, those of the channel faders on its dimmer and on that channel (Doses.lookLevel, T35).
   * No caller yet: this signature is the contract T35 keeps for T5, which doses its layers' `level` with it
   * (docs/todo.md, T5); the frame and dmx.explain call Doses.lookLevel on their own snapshot.
   */
  lookLevelOn(look: Pick<Look, "id">, fixtureId: string, offset?: number, doses = this.doses()): number {
    return doses.lookLevel(look.id, fixtureId, offset);
  }

  /**
   * Doses what a look paints on one fixture (`heads`, its halo spelt out already) by the level its groups give it,
   * channel by channel: one factor for the whole fixture in the usual case; when a channel fader linked to one of
   * those groups holds only some of its colours, each component by the level on its own channel, a whole-fixture
   * colour spelt out head by head first (as Venue.followAccents does). True when anything was dosed.
   */
  private doseLookColours(doses: Doses, lookId: string, fixtureId: string, heads: Map<number, Color>): boolean {
    const light = doses.light(fixtureId);
    const colours = light ? [...light.colours] : [];
    const levels = new Map(colours.map((o) => [o, doses.lookLevel(lookId, fixtureId, o)]));
    const values = [...levels.values()];
    const uniform = values.every((v) => v === values[0]) ? (values[0] ?? doses.lookLevel(lookId, fixtureId, light?.dimmers[0])) : undefined;
    if (uniform !== undefined) {
      if (uniform === 1) return false;
      for (const [h, c] of heads) heads.set(h, scaleColor(c, uniform));
      return true;
    }
    const r = this.venue.resolve(fixtureId);
    if ("error" in r) return false; // no definition: no light channel either (unreachable with levels to tell apart)
    const whole = heads.get(-1);
    if (whole) {
      heads.delete(-1);
      for (const h of r.heads.keys()) if (!heads.has(h) && (!r.accent.has(h) || r.follow)) heads.set(h, wholeColorAt(whole, h));
    }
    const lowest = Math.min(...values);
    for (const [h, c] of heads) {
      const comps = r.heads.get(h) ?? {};
      const out: Color = {};
      if (c[AUTO_WHITE]) out[AUTO_WHITE] = c[AUTO_WHITE];
      for (const [comp, v] of Object.entries(c) as [ColorComponent, number][]) {
        const offset = comps[comp];
        out[comp] = v * ((offset === undefined ? undefined : levels.get(offset)) ?? lowest);
      }
      heads.set(h, out);
    }
    return true;
  }

  /** A channel fader's travel: its level within its range (a QLC+ slider limited to 0..200 never goes past 200), 0..1 of 255. */
  private faderTravel(fader: ChannelFader): number {
    return faderTravel(fader.range, this.faderLevel(fader));
  }

  /**
   * Why a DMX channel has its value (groups-masters.md, « Console DMX »): the fixture and channel
   * it belongs to, the grand master and the DCAs dosing that fixture, the channel faders and the
   * raw-channel looks writing it, and the rules that bounded it on the last frame. The caller adds
   * the output value and any forcing from the console, which live in the engine.
   */
  explainChannel(universe: number, channel: number, frame?: Uint8Array): ChannelExplanation {
    // an installed fixture first: an absent one on the same address sends nothing there
    const fixture = [...this.venue.installed(), ...this.venue.fixtures.list().filter((f) => this.venue.absent.has(f.id))].find((f) => {
      if (f.universe !== universe || channel < f.address) return false;
      const resolved = this.venue.resolve(f.id);
      return channel < f.address + ("error" in resolved ? 1 : resolved.mode.channels.length);
    });
    if (!fixture) return { fixture: undefined, faders: [], rawLooks: [], clamps: [] };
    const offset = channel - fixture.address;
    const r = this.venue.resolve(fixture.id);
    const name = "error" in r ? undefined : r.mode.channels[offset];
    const attribute = name && !("error" in r) ? r.def.channels.get(name)?.attribute : undefined;
    // the colour head the channel drives, when the fixture has several (declared or deduced), and whether it is an accent one
    const head = "error" in r || r.heads.has(-1) ? undefined : this.venue.headOf(r, offset);
    const cap = "error" in r ? undefined : r.colourCeil.get(offset);
    const above = cap === undefined || "error" in r ? undefined : functionAbove(r.def.channels.get(name ?? ""), cap);
    // the same rule as the frame's (show/dca.ts), on a snapshot taken now
    const index = this.dcaIndex();
    const doses = this.doses(index);
    const named = (ids: Iterable<string>) => index.groups(ids).map((g) => ({ id: g.id, name: g.name, own: index.own(g.id) }));
    const dcas = this.dcasOf(fixture.id, index).map((g) => ({ id: g.id, name: g.name, own: index.own(g.id), effective: index.effective(g.id) }));
    // each fader's own value here, by the very function the frame uses (Doses.faderValue)
    const faders = this.faders
      .list()
      .filter((f) => f.channels.some((c) => c.fixture === fixture.id && c.offset === offset))
      .map((f) => {
        const travel = this.faderTravel(f);
        const v = doses.faderValue(f, travel, fixture.id, offset);
        return { id: f.id, name: f.name, level: f.level, sent: this.faderLevel(f), travel, dca: f.dca, effective: v.level, dcas: named(v.dcas), ...(v.grandMaster ? { grandMaster: doses.grandMaster } : {}), ...(v.doses ? { doses: true as const } : {}) };
      });
    // a raw write the look's colour choices take out (rawSkipped) is not written: not told either
    const writes = (look: Look) => look.channels?.targets.some((t, k) => t.fixture === fixture.id && t.offset === offset && !this.rawSkipped(look, this.rawRowNow(look))?.has(k)) ?? false;
    const leaving = [...this.releasing.values(), ...[...this.crossfades.values()].flatMap((x) => x.outgoing)].map(({ look }) => look);
    const light = doses.light(fixture.id);
    // what this channel is to the doses: the fixture's dimmer, one of its colours, or a machine channel (not light: never dosed)
    const kind = !light || !isLight(light, offset) ? ("machine" as const) : light.dimmers.includes(offset) ? ("dimmer" as const) : ("colour" as const);
    const bodyColours = new Set(!("error" in r) ? [...r.heads].filter(([h]) => !r.accent.has(h)).flatMap(([, comps]) => Object.values(comps)) : []);
    const raws = [
      ...[...this.active.values()].filter(({ look }) => writes(look)).map(({ look }) => ({ look, leaving: false })),
      ...leaving.filter((look) => writes(look) && !this.active.has(look.id)).map((look) => ({ look, leaving: true })),
    ].filter((l, i, all) => all.findIndex((x) => x.look.id === l.look.id) === i);
    // the looks dosing their light by their colours here (painting the body), as venue.toDmx classes them
    const bodyPainters = raws.length && kind !== "machine" ? new Set(this.paintingLooks(fixture.id, (heads) => this.venue.lightsBody(fixture.id, heads)).map((l) => l.id)) : new Set<string>();
    const functionLooks = new Set<string>();
    // the value each look writes now on a target, at the step it is on: a value above the ceiling of a capped colour channel is a function
    const writtenNow = (look: Look, k: number): number | undefined => {
      const ch = look.channels;
      const player = this.active.get(look.id)?.player ?? [...this.releasing.values(), ...[...this.crossfades.values()].flatMap((x) => x.outgoing)].find((x) => x.look.id === look.id)?.player;
      if (!ch || !player) return undefined;
      const step = player.rawStep(this.now(), this.tempo.state().beats, ch.steps.length, ch.syncColorSteps);
      return step === undefined ? undefined : (ch.steps[step]?.[k] ?? 0);
    };
    const functionAt = (look: Look, k: number, at: number): boolean => !("error" in r) && aboveCeiling(r.colourCeil, at, writtenNow(look, k) ?? 0);
    // a look staying dark without a colour has its dimmer held back while no look colours the fixture: the rule of
    // venue.toDmx and composeTracks (givesColour; painting a full head, lightsBody), read on the looks playing or leaving
    let coloured: boolean | undefined;
    const isColoured = (): boolean => {
      if (coloured !== undefined || "error" in r) return coloured ?? false;
      const givers = { body: bodyColours, wheel: r.wheel?.offset, isFunction: (o: number, v: number) => aboveCeiling(r.colourCeil, o, v) };
      const playing = [...[...this.active.values()].map(({ look }) => look), ...leaving];
      // a look turning the fixture off paints black: no colour (look.fixtureColour « off »)
      coloured = this.paintingLooks(fixture.id, (heads) => this.venue.lightsBody(fixture.id, heads)).some((l) => this.looks.get(l.id)?.fixtureColour?.[fixture.id] !== "off")
        || playing.some((look) => (look.channels?.targets ?? []).some((t, k) => t.fixture === fixture.id && !this.rawSkipped(look, this.rawRowNow(look))?.has(k) && givesColour(givers, t.offset, writtenNow(look, k) ?? 0)));
      return coloured;
    };
    const heldDark = (look: Look): boolean => kind === "dimmer" && look.dimmerAlone === "dark" && !isColoured();
    let rawLooks = raws.map(({ look, leaving: out }) => {
      const targets = (look.channels?.targets ?? []).map((t, k) => ({ ...t, k })).filter((t) => t.fixture === fixture.id);
      // a capped colour channel the look writes a function on counts as no colour: undosed, like a machine channel
      const byColour = bodyPainters.has(look.id) || targets.some((t) => bodyColours.has(t.offset) && !functionAt(look, t.k, t.offset));
      const byDimmer = targets.some((t) => light?.dimmers.includes(t.offset));
      const here = targets.filter((t) => t.offset === offset);
      // as toDmx selects: a function written by any target of the look on this channel wins the byte over its level writes
      const fnOnly = cap !== undefined && here.some((t) => functionAt(look, t.k, offset));
      if (fnOnly) functionLooks.add(look.id);
      // the level is told only where venue.toDmx applies it (rawLevelApplies); on a fixture with tracks, where
      // composeTracks applies it: always on a colour, on the dimmer of a lamp or of a look lighting it by that dimmer only
      const applies = !("error" in r) && r.tracks ? kind === "colour" || r.levelDimmer || !byColour : rawLevelApplies(kind, { byColour, byDimmer });
      const level = kind !== "machine" && applies ? doses.lookLevel(look.id, fixture.id, offset) : 1;
      return { id: look.id, name: look.name, ...(out ? { leaving: true as const } : {}), ...(level === 1 ? {} : { level }), ...(heldDark(look) ? { heldDark: true as const } : {}) };
    });
    // a raw dimmer, or a raw colour of a fixture without a dimmer, is light: the intensity doses what a look writes there
    // a function reaches a capped colour channel (a look writing one, a fader asking one): it wins the byte and goes out as it is,
    // dosed by no grand master nor DCA, whatever colour level, painting or fader is beside it
    // a fader sends a function when the byte it really sends, after its own DCA, is above the ceiling
    const asksFunction = (f: { effective: number }) => aboveCeiling(light?.ceilings ?? new Map(), offset, faderByte(f.effective));
    const functionReaches = cap !== undefined && (functionLooks.size > 0 || faders.some(asksFunction));
    if (functionReaches) rawLooks = rawLooks.map((l) => { const { level, ...rest } = l; void level; return rest; });
    const rawDosed = !functionReaches && rawLooks.length > 0 && !!light && carriesLight(light, offset);
    // the DCAs a channel fader links to this light channel: they dose the looks writing it too
    const viaFaders = functionReaches ? [] : named(doses.showDcas(fixture.id, offset));
    const ruleNames = new Map(this.rulesInForce().map((x) => [x.id, x.name]));
    const clamps = this.lastClamps.filter((c) => c.fixture === fixture.id && c.channel === name).map(({ rule, from, to }) => ({ rule, from, to, ...(ruleNames.get(rule) ? { name: ruleNames.get(rule)! } : {}) }));
    // a lamp's colour wheel: the slot held, its real colour, and how far it is from the colour asked
    const held = !("error" in r) && r.lampOnly && r.wheel?.offset === offset ? this.wheels.get(fixture.id) : undefined;
    const slot = held && !("error" in r) ? r.wheel?.slots.find((s) => s.min === held.slot) : undefined;
    const wheel = held && slot ? { slot: slot.name, color: slotHex(slot), ...(held.asked ? { asked: held.asked } : {}), gap: held.gap } : undefined;
    // the looks painting this colour channel's head (or the whole fixture) at their current step, read only when asked;
    // on a lamp's wheel, those lighting its body (a halo alone turns no wheel)
    const onWheel = !("error" in r) && r.lampOnly && r.wheel?.offset === offset;
    // fadeable tracks (T5): the wheel follows its own rule (T18), never faded; pan/tilt belong to the motion layer
    const track = "error" in r || !r.tracks || motionOffsets(r).has(offset) ? undefined : r.tracks.fade.has(offset) && !onWheel ? ("fade" as const) : ("jump" as const);
    // pan/tilt: the motion layer places the head; a look writing the channel raw is a source only when it holds the axis
    const motion = "error" in r ? undefined : this.motion.explain(fixture.id, r, offset);
    const isColour = onWheel || (!("error" in r) && [...r.heads.values()].some((c) => Object.values(c).includes(offset)));
    const paintsHere = (heads: Set<number>): boolean => (onWheel ? this.venue.lightsBody(fixture.id, heads) : heads.has(-1) || (head !== undefined && heads.has(head.head)));
    // a painting look's colour here carries the level its groups give it on this channel (colorsOf)
    const painting = isColour
      ? this.paintingLooks(fixture.id, paintsHere).map((l) => {
          const level = doses.lookLevel(l.id, fixture.id, onWheel ? undefined : offset);
          return level === 1 ? l : { ...l, level };
        })
      : [];
    const reset = "error" in r || this.venue.absent.has(fixture.id) ? undefined : this.resetPreview(r);
    const until = reset ? this.resets.get(fixture.id) : undefined;
    const remaining = until === undefined ? 0 : until - this.now();
    const blockedBy = frame && !("error" in r) && !this.venue.absent.has(fixture.id)
      ? new ModeDependencies(this.venue, r).blocking(offset, frame) : [];
    // `undosed` (with `ceiling`) when a function wins the byte of a capped colour channel: a look writing one, or a fader whose own sent value is above the ceiling
    return {
      ...(blockedBy.length ? { blockedBy } : {}),
      ...(painting.length ? { paintingLooks: painting } : {}),
      ...(wheel ? { wheel } : {}),
      ...(track ? { track } : {}),
      fixture: { id: fixture.id, name: fixture.name, offset: offset + 1, channel: name, attribute, definition: !("error" in r), ...(head ? { head: head.head, ...(head.accent ? { accent: true as const } : {}) } : {}) },
      intensity: { grandMaster: this.settings.grandMaster, grandMasterSent: this.grandMasterLevel(), dcas, factor: this.intensityOf(fixture.id, index), ...(rawDosed ? { dosesRaw: true as const } : {}) },
      ...(viaFaders.length ? { faderDcas: { dcas: viaFaders, factor: index.product(viaFaders.map((d) => d.id)) } } : {}),
      ...(kind === "machine" || functionReaches ? { undosed: true as const } : {}),
      ...(cap === undefined ? {} : { ceiling: { value: cap, ...(above === undefined ? {} : { above }) } }),
      faders,
      rawLooks: motion ? rawLooks.filter((l) => `look:${l.id}` === motion.owner) : rawLooks,
      ...(motion ? { motion } : {}),
      clamps,
      ...(reset ? { resettable: true as const, reset: { ...reset, ...(remaining > 0 ? { secondsLeft: Math.ceil(remaining / 1000) } : {}) } } : {}),
    };
  }

  /** The fixtures a look leaves out: those it leaves to the other looks, and those of the groups whose presets exclude it. */
  private excludedFrom(look: Look): Set<string> {
    // the fixtures it leaves to the other looks (look.fixtureColour « others ») take the path of a group's exclusion
    const excluded = new Set<string>(Object.entries(look.fixtureColour ?? {}).flatMap(([f, choice]) => (choice === "others" ? [f] : [])));
    // a look sampled alone (sampleLook « Seul ») plays without the show's groups: none leaves it out
    for (const g of this.alone ? [] : this.groups.list()) if (g.presets.excluded.includes(look.id)) for (const f of this.fixturesOf(g.id)) excluded.add(f);
    return excluded;
  }

  /**
   * The looks painting a fixture's heads that `here` accepts (dmx.explain), read only when asked, never per frame:
   * the heads the cells of a look's current step paint — the cells it leaves empty paint nothing, nor does a look
   * that only holds raw channels — through the frame's own path (Venue.paintCanvas, then its halo spelt out by
   * Venue.followAccents), in the order the looks compose: the ones leaving (an exit fade, under a crossfade), then
   * the ones playing. Under `looksMerge: "last"`, a playing look a later playing look also paints there is covered.
   */
  private paintingLooks(fixtureId: string, here: (heads: Set<number>) => boolean): NonNullable<ChannelExplanation["paintingLooks"]> {
    const now = this.now();
    const beats = this.tempo.state().beats;
    const paints = ({ look, player }: { look: Look; player: LookPlayer }): boolean => {
      if (this.excludedFrom(look).has(fixtureId)) return false;
      const own = emptyFrame();
      try {
        this.venue.paintCanvas(own, look.canvas, player.render(now, beats));
        if (look.fixtureColour) this.venue.paintOff(own.colors, fixturesChosen(look, "off", this.venue.cellTargets(look.canvas)));
      } catch {
        return false; // an unknown canvas paints nothing
      }
      const sheet = own.colors.get(fixtureId);
      if (!sheet?.size) return false;
      this.venue.followAccents(new Map([[fixtureId, sheet]]));
      return here(new Set(sheet.keys()));
    };
    const leaving = [...this.releasing.values(), ...[...this.crossfades.values()].flatMap((x) => x.outgoing)]
      .filter((l, i, all) => !this.active.has(l.look.id) && all.findIndex((x) => x.look.id === l.look.id) === i && paints(l))
      .map(({ look }) => ({ id: look.id, name: look.name, leaving: true as const }));
    const playing = [...this.active.values()].filter(paints).map(({ look }) => ({ id: look.id, name: look.name }));
    const last = this.settings.looksMerge === "last";
    return [...leaving, ...playing.map((l, i) => (last && i < playing.length - 1 ? { ...l, covered: true as const } : l))];
  }

  /**
   * Intensity of a fixture: grand master × the own level of every DCA covering it — directly, by selector
   * or through any sub-group —, each once (T35, docs/specs/groups-masters.md, « Calcul »).
   */
  intensityOf(fixtureId: string, index = this.dcaIndex()): number {
    return this.grandMasterLevel() * index.product(index.covering(fixtureId));
  }

  /**
   * The rules bounding the output now: the engine's built-in ones (the Reset protection), then those
   * of no program or of the active one; not those for some callers only.
   */
  rulesInForce(program = this.activeProgram): Rule[] {
    return [...this.builtinRules(), ...rulesInForce([...this.venueRules.list(), ...this.rules.list()], program).filter((r) => !r.appliesTo && !isBuiltinRule(r.id))];
  }

  /** Rules of the engine itself, in force on every venue and show, neither deletable nor editable. */
  builtinRules(): Rule[] {
    return [resetProtectionRule()];
  }

  /** Voluntary resets (`fixture.reset`): fixture id → when the protection of its Reset channels comes back (runtime clock). */
  private readonly resets = new Map<string, number>();

  /** Binds a browser's confirmation to the fixture, its current patch and the Reset ranges it displayed. */
  resetPreview(fixture: ResolvedFixture): ResetPreview | undefined {
    const channels = resetChannels(fixture);
    if (!channels.length) return undefined;
    const { id, name, universe, address } = fixture.patch;
    const signature = createHash("sha256").update(JSON.stringify([
      this.store.root, this.venue.store.root, this.resetRoutingIdentity(), id, name, universe, address,
      fixture.def.manufacturer, fixture.def.model, fixture.mode.name, channels,
    ])).digest("hex");
    return { channels, signature };
  }

  /**
   * Resets a fixture on purpose: for RESET_WINDOW_MS, its Reset channels get the value that triggers
   * the reset (over the show and the console), the built-in protection lifted on those channels only
   * (a twin wired on the same address gets it too: it shares them); then the protection comes back.
   * Refused for a fixture without a Reset channel.
   */
  startReset(fixtureId: string): { fixture: string; channels: ResetChannel[]; until: number; seconds: number } {
    const r = this.venue.resolve(fixtureId);
    if ("error" in r) throw new Error(r.error);
    const channels = resetChannels(r);
    if (!channels.length) throw new Error(say(`${r.patch.name} n'a pas de canal Reset dans sa définition`, `${r.patch.name} has no Reset channel in its definition`));
    const until = this.now() + RESET_WINDOW_MS;
    this.onAuditionInvalidated?.();
    this.resets.set(fixtureId, until);
    return { fixture: fixtureId, channels, until, seconds: RESET_WINDOW_MS / 1000 };
  }

  /** Stops the voluntary resets under way (all, or one fixture's): the protection holds again at once. */
  cancelResets(fixtureId?: string): void {
    if (fixtureId === undefined) this.resets.clear();
    else this.resets.delete(fixtureId);
  }

  /** The DMX slots the voluntary resets send now: universe → 0-based index → value. */
  private resetSlots(now = this.now()): Map<number, Map<number, number>> {
    const slots = new Map<number, Map<number, number>>();
    for (const id of [...this.resets.keys()]) {
      const f = this.venue.fixtures.get(id);
      const r = this.venue.resolve(id);
      if (!this.resetting(id, now) || !f || "error" in r || this.venue.absent.has(id)) continue;
      const u = slots.get(f.universe) ?? new Map<number, number>();
      for (const c of resetChannels(r)) if (f.address - 1 + c.offset < 512) u.set(f.address - 1 + c.offset, c.value);
      slots.set(f.universe, u);
    }
    return slots;
  }

  /**
   * What a voluntary reset really sends, read in rendered buffers: per Reset channel, the value out
   * and, when it is not the reset's, the rules that moved that slot on the last frame (by name,
   * through whichever fixture shares it). Blackout and the output's standby are the caller's to
   * tell: they live in the engine and the router.
   */
  resetOutcome(fixtureId: string, buffers: readonly Uint8Array[]): { name: string; value: number; sent: number; rules: string[]; beyond?: true }[] {
    const f = this.venue.fixtures.get(fixtureId);
    const r = this.venue.resolve(fixtureId);
    if (!f || "error" in r) return [];
    const names = new Map(this.rulesInForce().map((x) => [x.id, x.name || x.id]));
    const slotOf = (c: Clamp): number | undefined => {
      const o = this.venue.fixtures.get(c.fixture);
      const ro = this.venue.resolve(c.fixture);
      if (!o || o.universe !== f.universe || "error" in ro) return undefined;
      const offset = ro.mode.channels.indexOf(c.channel);
      return offset < 0 ? undefined : o.address - 1 + offset;
    };
    return resetChannels(r).map((c) => {
      const index = f.address - 1 + c.offset;
      // past channel 512: the fixture runs off its universe, that channel is never sent
      if (index >= 512) return { name: c.name, value: c.value, sent: 0, rules: [], beyond: true as const };
      const sent = buffers[f.universe - 1]?.[index] ?? 0;
      const rules = sent === c.value ? [] : [...new Set(this.lastClamps.filter((x) => slotOf(x) === index).map((x) => names.get(x.rule) ?? x.rule))];
      return { name: c.name, value: c.value, sent, rules };
    });
  }

  /** Whether a voluntary reset of this fixture is under way; a closed window is forgotten. */
  resetting(fixtureId: string, now = this.now()): boolean {
    const until = this.resets.get(fixtureId);
    if (until === undefined) return false;
    if (now < until) return true;
    this.resets.delete(fixtureId);
    return false;
  }

  /** The rules in force for some callers only (appliesTo) that concern this one. */
  callerRules(caller: { origin?: string; role?: string }): Rule[] {
    return rulesInForce([...this.venueRules.list(), ...this.rules.list()], this.activeProgram).filter(
      (r) => r.appliesTo && ((caller.origin !== undefined && r.appliesTo.origins?.includes(caller.origin as never)) || (caller.role !== undefined && r.appliesTo.roles?.includes(caller.role))),
    );
  }

  /** Activates a rule program (undefined = none); returns whether it changed. */
  selectProgram(id: string | undefined): boolean {
    if (id !== undefined && !this.programs.get(id)) throw new Error(say(`programme inconnu : ${id}`, `unknown program: ${id}`));
    const changed = this.activeProgram !== id;
    if (changed) this.onAuditionInvalidated?.();
    this.activeProgram = id;
    return changed;
  }

  /** The program a MIDI Program Change selects, if any. */
  programFor(channel: number, number: number): RuleProgram | undefined {
    return this.programs.list().find((p) => p.programChange === number && p.channel === channel);
  }

  /** Tags and groups by kind of fixture to propose (venue/grouping.ts): nothing is written. */
  typeGrouping(): TypeGrouping {
    const fixtures = this.venue.fixtures.list().map((f) => {
      const own = { id: f.id, name: f.name, tags: f.tags, ...(f.role ? { role: f.role } : {}) };
      const r = this.venue.resolve(f.id);
      if ("error" in r) return { ...own, type: "", moving: false, machine: false, colour: false };
      const channels = r.mode.channels.map((n) => r.def.channels.get(n));
      return { ...own, type: r.def.type, moving: Boolean(r.pan || r.tilt), machine: channels.some((c) => c?.tags.includes("machine")), colour: channels.some((c) => c?.attribute === "color") };
    });
    const proposal = proposeTypeGrouping(fixtures, this.groups.list().map(existingGroup));
    // the tags live in the venue: the live groups of the other shows on it change too
    const elsewhere = this.otherShowsGroups().flatMap((o) => affectedGroups(fixtures, proposal.tags, o.groups.map(existingGroup)).map((a) => ({ ...a, show: o.show })));
    return { ...proposal, affected: [...proposal.affected, ...elsewhere] };
  }

  /** The groups of the other shows playing on this venue (set by the plugin, which reads their folders); none in tests. */
  otherShowsGroups: () => { show: string; groups: Group[] }[] = () => [];

  // ---- the motion layer (show/motion-controller.ts): thin delegates, so that the commands and the tests keep their calls

  /** Moving heads of the venue (fixtures with pan or tilt), in patch order. */
  movingHeads(): string[] {
    return this.motion.movingHeads();
  }

  /** Fixtures moved by a look, in row order (canvas order, or by X position for a group). */
  movedBy(look: Look): string[] {
    return this.motion.movedBy(look);
  }

  /** Sets a manual position (normalised pan/tilt) on fixtures: the manual claim of the motion layer, above the looks until released. */
  setPosition(fixtures: string[], p: Partial<Position>, how: "direct" | "glide" = "direct"): void {
    this.motion.setPosition(fixtures, p, how);
  }

  nudgePosition(fixture: string, axis: keyof Position, delta: number, published: number | undefined): boolean {
    return this.motion.nudgePosition(fixture, axis, delta, published);
  }

  /** Releases manual positions (all when no fixture is given): the layer below takes the heads, gliding; returns the released fixtures. */
  releasePositions(fixtures?: string[]): string[] {
    return this.motion.releasePositions(fixtures);
  }

  /** Recalls a named position on heads (T32, a manual gesture): one manual claim per head reading the position on every frame. */
  recallPreset(id: string, fixtures: string[]): void {
    this.motion.recallPreset(id, fixtures);
  }

  /** Deletes a named position (T32), its coverage noted first for the looks following it. */
  deletePositionPreset(id: string): boolean {
    return this.motion.deletePositionPreset(id);
  }

  /** Notes the zone the heads were just aimed at (T28): their manual entries say it until a gesture replaces them. */
  markAimedZone(fixtures: readonly string[], zone: string): void {
    this.motion.markAimedZone(fixtures, zone);
  }

  /** The zone a head was aimed at and still holds by hand, if any (T28). */
  aimedZone(fixture: string): string | undefined {
    return this.motion.aimedZone(fixture);
  }

  /** The named position a head was recalled to and still holds by hand, if any (T32). */
  recalledPreset(fixture: string): string | undefined {
    return this.motion.recalledPreset(fixture);
  }

  /** Where a named position puts a head now (T32), from where it was sent by default, or why it cannot. */
  presetPosition(id: string, head: string, from?: Position): Position | { error: string; limited?: true } {
    return this.motion.presetPosition(id, head, from);
  }

  /** Where `head` points to aim at `point` now, from where it was sent by default, or why it cannot. */
  aimNow(head: string, point: Point3, from?: Position): Position | { error: string; limited?: true } {
    return this.motion.aimNow(head, point, from);
  }

  /** The manual position of a head, if any; an axis it does not place is where the head was last sent. */
  manualPosition(fixture: string): Position | undefined {
    return this.motion.manualPosition(fixture);
  }

  /** Where a head is now, as saving a named position captures it (T32). */
  positionNow(fixture: string): Position {
    return this.motion.positionNow(fixture);
  }

  /** A fixture's basis now (show/position-presets.ts `basisOf`): undefined when it is not patched. */
  positionBasis(fixture: string): string | undefined {
    return this.motion.positionBasis(fixture);
  }

  /** A covered head as `positionStale` judges it now (its basis, its stops): undefined when it is not patched. */
  positionHeadNow(fixture: string): HeadNow | undefined {
    return this.motion.positionHeadNow(fixture);
  }

  /** Whether a stored pan/tilt of `head` points at `point` with the head as it is now (within 0.05°). */
  pointsAt(head: string, p: Position, point: Point3): boolean {
    return this.motion.pointsAt(head, p, point);
  }

  /** Why each moving head is where it is (engine/motion.ts, HeadStatus), on the last frame rendered. */
  motionStatus(): ReadonlyMap<string, HeadStatus> {
    return this.motion.motionStatus();
  }

  /** The logical position a moving head was really sent on the last frame (after the rules and the guard). */
  sentPosition(fixture: string): Position | undefined {
    return this.motion.sentPosition(fixture);
  }

  /** « Rendre la main »: on a target, releases only the strongest top layer present among its heads, axis by axis. */
  releaseTop(fixtures?: string[]): { fixture: string; released: string[] }[] {
    return this.motion.releaseTop(fixtures);
  }

  /** `position.home`: releases every claim on heads (but a lock): they glide to their rest position. */
  homePositions(fixtures?: string[]): { fixture: string; released: string[] }[] {
    return this.motion.homePositions(fixtures);
  }

  /** Lets heads out of the hold a Panic left (all the moving heads when none is given); returns the heads that were held. */
  releaseHold(fixtures?: string[]): string[] {
    return this.motion.releaseHold(fixtures);
  }

  /** Panic (R10): every claim present is released and the heads hold where they are. Call it before stopping the looks. */
  holdPositions(): void {
    this.motion.holdPositions();
  }

  /** Where a path stop puts `head` (T28), or why the head cannot go there. */
  pathStopAt(stop: PathStop, head: string): StopPosition {
    return this.motion.pathStopAt(stop, head);
  }

  /** How a path stop is named in a message and in the editor. */
  pathStopName(stop: PathStop): string {
    return this.motion.pathStopName(stop);
  }

  /** Remembers the name of a zone, named position or target being deleted: what still cites it says it by name (T28). */
  rememberGoneName(kind: GoneKind, id: string, name: string): void {
    this.motion.rememberGoneName(kind, id, name);
  }

  /** The last known name of something deleted (`rememberGoneName`), else its id. */
  goneName(kind: GoneKind, id: string): string {
    return this.motion.goneName(kind, id);
  }

  /** A look's path as it will play (T28), each stop resolved for each head, with what to know ahead; undefined for a look without a path. */
  pathReport(look: Look): { heads: string[]; stops: { name: string; gone?: string; heads: ({ id: string } & StopPosition)[] }[]; warnings: PathWarning[] } | undefined {
    return this.motion.pathReport(look);
  }

  /** Points fixtures at a point of the stage (metres); returns per-fixture results. */
  aim(
    fixtures: string[],
    target: { x: number; y: number; z: number },
    near?: Position,
    opts?: AimOptions & { ignoreStops?: boolean },
  ): { fixture: string; pan?: number; tilt?: number; error?: string; unplaced?: true }[] {
    return this.motion.aim(fixtures, target, near, opts);
  }

  /** The box a target's point moves in: its own bounds, else the stage volume. */
  targetBounds(t: Pick<Target, "bounds">): Bounds {
    return this.motion.targetBounds(t);
  }

  /** Where a new target's point starts: the middle of its bounds, at a standing person's face. */
  newTargetPoint(bounds?: Bounds): Point3 {
    return this.motion.newTargetPoint(bounds);
  }

  /** The installed moving heads a target moves, each once. */
  targetHeads(t: Pick<Target, "fixtures" | "group">): string[] {
    return this.motion.targetHeads(t);
  }

  /** Where a target's point is now: its point within its bounds, gliding per axis when it has a smoothing. */
  targetPoint(t: Target): Point3 {
    return this.motion.targetPoint(t);
  }

  /** Moves a target's point (the axes given), bounded: live state, written without a backup. */
  moveTarget(id: string, p: Partial<Point3>): Target {
    return this.motion.moveTarget(id, p);
  }

  /** Engages or disengages a target (T24): engaged, it claims its heads at the target layer, the last engaged on top. */
  engageTarget(id: string, on: boolean, at = Date.now()): Target {
    return this.motion.engageTarget(id, on, at);
  }

  /** Panic (T24, decision Q2): every target disengaged; the heads hold where they are. Returns the ids disengaged. */
  disengageTargets(): string[] {
    return this.motion.disengageTargets();
  }

  /** Why a head holds for a target, as data, from the error the motion report gives (the last frame rendered). */
  holdOf(error: string): TargetHold | undefined {
    return this.motion.holdOf(error);
  }

  /** The no-aim zones closed now: those no playing look of their `allowLooks` opens (the guard's reading). */
  closedNoAim(): Zone[] {
    return this.motion.closedNoAim();
  }

  /**
   * The looks that claim heads at `now` (MotionHost.claimingLooks), in the order the motion layer reads them: those
   * fading out on exit (to the end of their fade, as their colours), those leaving under a crossfade, those playing.
   */
  private claimingLooks(now: number): { look: Look; player: LookPlayer; priority: number }[] {
    const out: { look: Look; player: LookPlayer; priority: number }[] = [];
    for (const r of this.releasing.values()) if (exitProgress(r, now) < 1) out.push(r);
    for (const x of this.crossfades.values()) for (const o of x.outgoing) if (this.outWeight(o, now) > 0) out.push(o);
    for (const a of this.active.values()) out.push(a);
    return out;
  }

  /** Renders the playing looks into DMX buffers. */
  identifyFixture(id: string, buffer: Uint8Array | undefined, caller: { origin: string; role?: string }, current: () => boolean): void {
    const now = this.now();
    if (this.identification && now < this.identification.until) {
      throw new Error(say("Un repérage vient d’être demandé.", "A fixture identification was just requested."));
    }
    const fixture = this.venue.resolve(id);
    const light = "error" in fixture ? undefined : identifyLight(fixture);
    if (!light || this.venue.absent.has(id) || !buffer || !isolatedLight(this.venue, light) ||
      this.resetting(id) || this.identificationParked(light)) {
      throw new Error(say("Cet appareil ne permet pas le repérage dans le patch actuel.", "This fixture cannot be identified in the current patch."));
    }
    if (!isSteadyLight(light, buffer)) {
      throw new Error(say("L’appareil doit déjà être en lumière fixe, avec le shutter ouvert.", "The fixture must already be set to steady light, with its shutter open."));
    }
    const candidate = this.identificationFrame(light, buffer, caller, this.rulesInForce());
    if (!candidate) {
      throw new Error(say("Les masters ou les règles du show empêchent le repérage.", "The show’s masters or rules prevent identification."));
    }
    if (!identificationVisible(light, buffer, candidate.preview)) {
      throw new Error(say("Le repérage n’ajouterait pas de lumière à cet appareil.", "Identification would not add light to this fixture."));
    }
    this.identification = { light, until: now + IDENTIFY_MS, caller, current, cancelled: false };
  }

  private identificationParked(light: IdentifyLight): boolean {
    const { universe, address } = light.fixture.patch;
    const parked = this.consoleSlots().get(universe);
    return Boolean(parked && Array.from(parked).some(index => index >= address - 1 && index < address - 1 + light.fixture.mode.channels.length));
  }

  private identificationFrame(light: IdentifyLight, buffer: Uint8Array, caller: { origin: string; role?: string }, rules: Rule[]): { candidate: Uint8Array; preview: Uint8Array } | undefined {
    const fixture = light.fixture;
    const controls = light.steadiness.map(({ offset }) => offset);
    const offsets = light.light.concat(light.colours, controls);
    const zoneOfFixture = this.zoneLookup();
    const callerRules = this.callerRules(caller);
    const offsetsMatch = (rule: Rule, targets: number[]) => targets.some(offset => {
      const channel = fixture.def.channels.get(fixture.mode.channels[offset] ?? "");
      return channel && ruleApplies(rule, fixture, channel, zoneOfFixture);
    });
    if (callerRules.some(rule => offsetsMatch(rule, offsets)) ||
      rules.some(rule => rule.steadySeconds !== undefined && offsetsMatch(rule, offsets) ||
        rule.hold !== undefined && offsetsMatch(rule, controls))) {
      return undefined;
    }
    const candidate = Uint8Array.from(buffer);
    if (!paintIdentification(light, candidate, this.intensityOf(fixture.patch.id))) {
      return undefined;
    }
    const review = Uint8Array.from(candidate);
    const ordinary = rules.filter(rule => !isBuiltinRule(rule.id));
    const clamps = applyRules(ordinary, fixture, review, zoneOfFixture);
    applyRules(ordinary.filter(rule => rule.locked), fixture, review, zoneOfFixture);
    const noAim = fixture.pan || fixture.tilt ? this.closedNoAim() : [];
    const position = fixture.patch.position;
    if ((noAim.length && (!position || noAim.some(zone => beamCrosses(position, this.venue.pointingOf(fixture, review), zone)))) ||
      !isSteadyLight(light, review) ||
      clamps.some(clamp => ordinary.some(rule => rule.id === clamp.rule && rule.onViolation !== "clamp"))) {
      return undefined;
    }
    return { candidate, preview: review };
  }

  private renderIdentification(buffers: Uint8Array[], now: number, rules: Rule[]): void {
    const active = this.identification;
    if (!active) {
      return;
    }
    if (now >= active.until) {
      this.identification = undefined;
      return;
    }
    if (active.cancelled) {
      return;
    }
    const { light, caller } = active;
    const { id, universe } = light.fixture.patch;
    const buffer = buffers[universe - 1];
    if (!buffer || !active.current() || this.venue.absent.has(id) || this.venue.resolve(id) !== light.fixture ||
      !isolatedLight(this.venue, light) || this.resetting(id, now) || this.identificationParked(light) || !isSteadyLight(light, buffer)) {
      active.cancelled = true;
      return;
    }
    const candidate = this.identificationFrame(light, buffer, caller, rules);
    if (!candidate) {
      active.cancelled = true;
      return;
    }
    buffer.set(candidate.candidate);
  }

  render(buffers: Uint8Array[], auditionBeforeRules?: () => void): void {
    this.store.assertAvailable();
    this.motion.withHeads(() => {
      const tempo = this.tempo.state();
      const now = this.now();
      this.advanceChains(now, tempo.beats);
      // the motion lock (T26): where the locked heads are frozen, and show.json written right after the frame
      this.motion.frozen.beginFrame(now, tempo.bpm);
      // manual colours whose fade back to the looks is over go, on a real frame only (strictBounds samples ahead, I1)
      this.colours.prune(now);
      const run = this.motion.run(tempo.bpm ?? FALLBACK_BPM);
      const errors = this.motion.frame(run, () => this.compose(buffers, now, tempo.beats, this.wheels, run, true));
      const rules = this.rulesInForce();
      if (auditionBeforeRules) {
        auditionBeforeRules();
        if (this.identification) this.identification.cancelled = true;
      } else {
        this.renderIdentification(buffers, now, rules);
      }
      // Rules mask: last stage of the show's output.
      this.lastClamps = this.mask(buffers, rules, this.holdSince);
      this.lastErrors = errors.concat(Array.from(this.active.values(), (a) => a.chainFailed).filter((message) => message !== undefined));
      // what the heads were really sent (the guard reads it again after the console and its own limits)
      this.motion.noteSent(buffers);
    });
  }

  /** The tempo now, read without moving the clock. */
  tempoBpm(): number {
    return (this.tempo.peek?.() ?? this.tempo.state()).bpm ?? FALLBACK_BPM;
  }

  /**
   * What would bound a look on its launch, among the rules that refuse or ask rather than clamp
   * (`onViolation`): its first four seconds are played in memory, with what plays now, and compared
   * with the same seconds without it. Nothing reaches the output and no state changes.
   */
  strictBounds(lookId: string, caller: LaunchCaller = {}): { rule: Rule; clamps: Clamp[] }[] {
    return this.launchBounds(lookId, caller);
  }

  private launchBounds(lookId: string, caller: LaunchCaller, check?: LaunchCheck): { rule: Rule; clamps: Clamp[] }[] {
    // a rule for some callers only bounds nothing on the output: on their launches, a clamp refuses
    const callerRules = new Map(this.callerRules(caller).map((rule) => [rule.id, rule]));
    for (const scope of caller.scopes ?? []) for (const rule of this.callerRules(scope)) callerRules.set(rule.id, rule);
    const forCaller = Array.from(callerRules.values(), (r) => r.onViolation === "clamp" ? { ...r, onViolation: "reject" as const } : r);
    const strict = [...this.rulesInForce().filter((r) => r.onViolation === "reject" || r.onViolation === "confirm"), ...forCaller];
    const look = this.looks.get(lookId);
    if (!strict.length || !look) return [];
    if (!check && this.active.has(lookId) && this.retryableParents(caller, [lookId]).next().done) return [];
    const universes = Math.max(1, ...this.venue.fixtures.list().map((f) => f.universe));
    const zoneById = this.zoneLookup();
    const t0 = this.now();
    const { beats: b0, bpm } = { bpm: 120, ...this.tempo.state() } as { beats: number; bpm?: number };
    // speed rules that refuse or ask: the pan/tilt course of the frames sampled is measured against them
    const speedRules = strict.filter((r) => r.maxDegPerSecond);
    const sample = (): Set<string> => {
      const seen = new Set<string>();
      const wheels = new Map(this.wheels); // played in memory: the wheels held on the output stay as they are
      // and so does the motion layer: its transitions are played from the state it has now, which is not kept
      const run = this.motion.run(bpm ?? FALLBACK_BPM);
      const blank = () => Array.from({ length: universes }, () => new Uint8Array(512));
      const eachFixture = (out: Uint8Array[], visit: (r: ResolvedFixture, buf: Uint8Array) => Clamp[]): void => {
        for (const f of this.venue.installed()) {
          const r = this.venue.resolve(f.id);
          const buf = out[f.universe - 1];
          if ("error" in r || !buf) continue;
          for (const c of visit(r, buf)) seen.add(JSON.stringify([c.rule, c.fixture, c.channel]));
        }
      };
      // where the heads are now, one frame before the first sample: what their speed is measured from
      const speeds = new Map<string, { v: number; t: number }>();
      if (speedRules.length) {
        const sent = emptyFrame();
        for (const [head, p] of this.motion.sent) sent.positions.set(head, p);
        const before = blank();
        this.venue.toDmx(sent, before, new Map(wheels), { now: t0, merge: this.settings.looksMerge });
        eachFixture(before, (r, buf) => (applySpeeds(speedRules, r, buf, t0 - STRICT_FRAME_MS, speeds, zoneById), []));
      }
      // capped at the widest tempo there is: a MIDI clock arriving in a burst reads as hundreds of thousands of BPM for
      // a tick, and the check would hold the engine for as many frames
      const step = STRICT_STEP_MS * Math.min(1, TEMPO_BOUNDS.max / Math.min(bpm ?? 120, UNBOUNDED_TAP_BOUNDS.max));
      for (let k = 0; k * step < STRICT_WINDOW_MS - 1e-6; k++) {
        const at = k * step;
        const sampled = blank();
        this.compose(sampled, t0 + at, b0 + ((at / 1000) * (bpm ?? 120)) / 60, wheels, run);
        this.motion.ownCourse(run); // the frames after the first follow the layer's own course
        eachFixture(sampled, (r, buf) => [...applyRules(strict, r, buf, zoneById), ...(speedRules.length ? applySpeeds(speedRules, r, buf, t0 + at, speeds, zoneById) : [])]);
      }
      // and where everything lands: one frame once every fade and every glide is over, so that a long glide towards
      // a forbidden position is bounded too (not its speed: no time is measured across that leap)
      const landed = blank();
      this.compose(landed, t0 + STRICT_ARRIVAL_MS, b0 + ((STRICT_ARRIVAL_MS / 1000) * (bpm ?? 120)) / 60, wheels, run);
      eachFixture(landed, (r, buf) => applyRules(strict, r, buf, zoneById));
      return seen;
    };
    // Only a speculative copy may prune a tail, retime a shared sub-look, promote a motion claim or
    // acquire a hold. A queued player shared with the parked table stays one player in that copy.
    const real = this.playback;
    const colours = this.colours;
    const fork = () => real.fork((player, copy) => {
      const order = this.launchOrder.get(player);
      if (order !== undefined) this.launchOrder.set(copy, order);
    });
    const without = this.aside(fork(), colours.fork(), () => {
      // A look coming back is compared without its old fade. Otherwise the fading copy could
      // already trip the rule, hiding what a fresh launch would do to that same channel.
      const omit = (node: Look, path: string[]): void => {
        if (!this.active.has(node.id)) {
          this.releasing.delete(node.id);
          for (const [key, cross] of this.crossfades) if (key === node.id || cross.outgoing.some((o) => o.look.id === node.id)) this.crossfades.delete(key);
        }
        if (path.length > MAX_SUB_LOOK_DEPTH) return;
        for (const edge of node.subLooks ?? []) {
          if (this.recalling && !this.recalling.get(node.id)?.children.has(edge.look)) continue;
          const child = this.looks.get(edge.look);
          if (child && !path.includes(child.id) && !(automaticLaunch(caller) && child.manualOnly) && !(caller.safeOnly && (child.manualOnly || child.danger))) omit(child, path.concat(child.id));
        }
      };
      omit(look, [look.id]);
      return this.motion.preview(sample);
    });
    const withIt = this.aside(fork(), colours.fork(), () => {
      const walk = this.walk(caller, t0, b0);
      if (!check) walk.root = { id: lookId };
      if (check && "rebuild" in check) {
        const playing = this.active.get(lookId);
        if (playing) this.rebuild(look, playing, walk);
      } else {
        const ancestors = check?.ancestors ?? [];
        this.launch(look, walk, ancestors, check?.link);
        this.retryBlocked(walk, ancestors.concat(lookId));
      }
      return this.motion.preview(sample);
    });
    const byRule = new Map<string, Clamp[]>();
    for (const key of withIt) {
      if (without.has(key)) continue;
      const [rule, fixture, channel] = JSON.parse(key) as [string, string, string];
      byRule.set(rule, [...(byRule.get(rule) ?? []), { rule, fixture, channel, from: 0, to: 0 }]);
    }
    return [...byRule].map(([id, clamps]) => ({ rule: strict.find((r) => r.id === id)!, clamps }));
  }

  /**
   * Runs `fn` on a playback and a colour layer of its own, with a copy of the faders' glides: whatever it launches,
   * holds or fades stays there, and the live ones, the launch and orphan counters, `alone` and the motion lock hook are
   * put back after, as they were. `alone`: the show's masters, groups and lock left out (sampleLook « Seul »).
   * Synchronous only: nothing else may run between the swap and the restore.
   */
  private aside<T>(playback: Playback, colours: ColourLayer, fn: () => T, alone = false): T {
    const saved = { playback: this.playback, colours: this.colours, glide: this.faderGlide, launches: this.launches, orphans: this.orphans, alone: this.alone, lock: this.motionLock };
    try {
      this.playback = playback;
      this.colours = colours;
      this.faderGlide = saved.glide.fork();
      this.alone = alone;
      if (alone) this.motionLock = () => "off";
      return fn();
    } finally {
      this.playback = saved.playback;
      this.colours = saved.colours;
      this.faderGlide = saved.glide;
      this.launches = saved.launches;
      this.orphans = saved.orphans;
      this.alone = saved.alone;
      this.motionLock = saved.lock;
    }
  }

  /**
   * A look (saved or not) played in memory (the look editor's visualizer, `look.frames`): its frames at `seconds` after
   * its launch, composed by the show's own code (`compose`: colours, fades, raw channels, sub-looks, the motion layer,
   * venue.toDmx) into buffers of its own. Nothing reaches the output and no live state changes; the rules and the guard
   * are not applied.
   *
   * - `mode: "alone"` (« Seul », the default): launched now on a stage where nothing plays. The grand master, the DCAs,
   *   the channel faders count as at full and the show's groups are left out; the other looks, the colours and positions
   *   applied by hand, the targets engaged by hand and the motion lock too. The heads glide from their rest positions.
   * - `mode: "live"` (« Avec ce qui joue »): launched over what plays, as `go` would launch it (`at` seconds ago): the
   *   other looks, masters, groups, manual layers, targets and locks as they are, merged as the engine merges them, the
   *   heads gliding from where they were sent. On a copy of the playback (launchBounds' scaffolding).
   *
   * `untouched`: the fixtures of the canvases of the look and of the sub-looks it launched that none of them gives
   * anything on that frame (no cell painted, a fixture left to the others by `fixtureColour`, no raw channel, not moved).
   * `step`: the colour step the look plays (0-based), for a look of more than one. A CPU budget (`budgetMs` on `cpuNow`,
   * SAMPLE_BUDGET_MS by default) covers the launch, the wheel's run-up (left out once past it), each frame and its reading
   * (`read`, given the fixtures of the looks launched): the frames asked after it are cut (one at least is made), `partial`. A random or weighted
   * order asked further than SAMPLE_MAX_STEPS steps is refused rather than drawn. `bpm`: the tempo the frames are timed
   * at (given, or the clock's, read without moving it). `fixtures`: those of the canvases, raw channels and moves of the
   * looks launched (the draft and its sub-looks).
   */
  sampleLook<R = LookSample>(look: Look, seconds: readonly number[], opts: LookSampleOptions<R> = {}): { bpm: number; partial: boolean; fixtures: string[]; samples: R[] } {
    this.store.assertAvailable();
    const live = opts.mode === "live";
    const universes = Math.max(1, ...this.venue.fixtures.list().map((f) => f.universe));
    const tempo = this.tempo.peek?.() ?? this.tempo.state();
    const bpm = opts.bpm ?? tempo.bpm ?? FALLBACK_BPM;
    const ago = live ? Math.max(0, opts.at ?? 0) : 0;
    const t0 = this.now() - ago * 1000;
    const b0 = tempo.beats - (ago * bpm) / 60;
    const asked = [...new Set(seconds)].sort((a, b) => a - b);
    // the launch frame first: the glides start there; then, when a colour wheel turns, the half second before the first
    // frame asked, so that a wheel enters the window on the slot it holds and not through a change it never made
    const preroll = (asked[0] ?? 0) > 0 && this.venue.installed().some((f) => this.venue.hasWheel(f.id))
      ? Array.from({ length: 5 }, (_, k) => Math.round(Math.max(0, asked[0]! - 0.5 + k * 0.1) * 1000) / 1000)
      : [];
    const times = [...new Set([0, ...preroll, ...asked])].sort((a, b) => a - b);
    const wanted = new Set(asked);
    const cpu = opts.cpuNow ?? (() => performance.now());
    const budget = opts.budgetMs ?? SAMPLE_BUDGET_MS;
    const started = cpu();
    const fork = () => this.playback.fork((player, copy) => {
      const order = this.launchOrder.get(player);
      if (order !== undefined) this.launchOrder.set(copy, order);
    });
    return this.aside(live ? fork() : new Playback(), live ? this.colours.fork() : this.colours.blank(), () =>
      this.motion.preview(() => {
        const run: MotionRun = live ? this.motion.run(bpm) : { state: emptyMotionState(), bpm, status: new Map(), bases: new Map() };
        const wheels = new Map<string, WheelChoice>(live ? this.wheels : []);
        const walk = this.walk({}, t0, b0);
        walk.root = { id: look.id };
        const playing = this.active.get(look.id);
        if (playing) {
          // live, the look already playing: rebuilt with its sub-looks reconciled, as an edit restarts it (restart)
          walk.recheckLinks = true;
          const a = this.rebuild(look, playing, walk);
          const adopted = this.adoptLinks(a, walk, [look.id]);
          this.retryBlocked(walk, [look.id]);
          for (const link of playing.look.subLooks ?? []) if (!adopted.has(link.look)) this.unhold(look.id, link.look, walk);
        } else this.launch(look, walk, []);
        const launched = [...new Set([look.id, ...walk.started, ...(look.subLooks ?? []).map((link) => link.look)])].flatMap((id) => {
          const a = this.active.get(id);
          return a ? [a] : [];
        });
        // every random or weighted draw a frame will make (the colour steps, a path with its own cadence; live, the looks
        // that played long before too) is drawn in order from the first: one asked too far is refused before any frame
        const end = asked.at(-1) ?? 0;
        const [endMs, endBeats] = [t0 + end * 1000, b0 + (end * bpm) / 60];
        const drawn = (order: string | undefined) => order === "random" || order === "weighted";
        for (const { look: l, player: p } of this.claimingLooks(t0)) {
          const path = l.move?.at?.path;
          const steps = Math.max(drawn(l.timing.order) ? p.position(endMs, endBeats) : 0, path && drawn(path.order) && !path.syncColorSteps ? p.position(endMs, endBeats, l.move?.every) : 0);
          if (steps > SAMPLE_MAX_STEPS)
            throw new Error(say(`« ${l.name} » tire ses pas au hasard depuis trop longtemps pour l'aperçu : reprenez depuis le début, ou montrez-le seul`, `“${l.name}” has drawn its steps at random for too long for the preview: start again from the beginning, or show it alone`));
        }
        const { left, fixtures } = this.leftToOthers(launched.map((a) => ({ look: a.look, player: a.player })));
        const player = this.active.get(look.id)?.player;
        const only = new Set(fixtures);
        const samples: R[] = [];
        let partial = false;
        let skipping = false;
        for (const s of times) {
          // the budget covers the preparation too: past it, the wheel's run-up is left out, the frames asked go on
          if (skipping && !wanted.has(s)) continue;
          const now = t0 + s * 1000;
          const beats = b0 + (s * bpm) / 60;
          const buffers = Array.from({ length: universes }, () => new Uint8Array(512));
          const errors = this.compose(buffers, now, beats, wheels, run);
          // live: the frames after the launch follow the layer's own course, as launchBounds plays them
          if (live) this.motion.ownCourse(run);
          if (!wanted.has(s)) {
            if (cpu() - started > budget) skipping = true;
            continue;
          }
          const stepPlayed = player && player.steps.length > 1 ? player.stepAt(Math.floor(Math.max(0, player.position(now, beats)))) : undefined;
          const sample: LookSample = { at: s, ...(stepPlayed === undefined ? {} : { step: stepPlayed }), buffers, untouched: left(now, beats), errors: [...new Set(errors)] };
          // read within the same budget (look.frames decodes here)
          samples.push(opts.read ? opts.read(sample, only) : (sample as R));
          if (s !== end && cpu() - started > budget) {
            partial = true;
            break;
          }
        }
        return { bpm, partial, fixtures: [...fixtures], samples };
      }, !live),
    !live);
  }

  /**
   * What the looks played in memory leave to the other looks on a frame: the fixtures of their canvases none of them
   * paints (a cell left empty, a fixture `fixtureColour` leaves to the others), writes a raw channel to, nor moves.
   */
  private leftToOthers(looks: readonly { look: Look; player: LookPlayer }[]): { left: (now: number, beats: number) => string[]; fixtures: Set<string> } {
    const fixed = new Set<string>();
    const cells = looks.map(({ look }) => (this.venue.canvases.has(look.canvas) ? this.venue.cellTargets(look.canvas) : []));
    for (const { look } of looks) {
      for (const t of look.channels?.targets ?? []) if (look.fixtureColour?.[t.fixture] !== "others") fixed.add(t.fixture);
      try {
        if (look.move && look.move.enabled !== false) for (const f of this.movedBy(look)) fixed.add(f);
      } catch {
        // an unknown group moves nothing
      }
    }
    const fixtures = new Set([...fixed, ...cells.flatMap((c) => c.flatMap((targets) => targets.map((t) => t.fixture)))]);
    const left = (now: number, beats: number): string[] => {
      const all = new Set<string>();
      const given = new Set(fixed);
      looks.forEach(({ look, player }, i) => {
        const step = player.state(now, beats);
        cells[i]!.forEach((targets, k) => {
          for (const t of targets) {
            all.add(t.fixture);
            const choice = look.fixtureColour?.[t.fixture];
            // « off » gives black: something given, not left to the others
            if (choice === "off" || (choice !== "others" && step[k])) given.add(t.fixture);
          }
        });
      });
      return [...all].filter((f) => !given.has(f));
    };
    return { left, fixtures };
  }

  /**
   * The show's output before the rules: looks, positions, levels, raw channels, channel faders. In this order: the fades
   * over drop, then each look on its own sheet merged onto the others (show setting looksMerge) — the looks fading out on
   * exit, those leaving under an incoming look, then the looks playing, so that a look just started (or still playing)
   * wins over the one leaving in colours, their weight riding into their raw channels the same way —, positions
   * and intensities, the colours applied by hand over the looks, venue.toDmx, the channel faders.
   */
  private compose(buffers: Uint8Array[], now: number, beats: number, wheels: Map<string, WheelChoice>, run: MotionRun, rememberManual = false): string[] {
    this.dropEndedFades();
    const pass = this.startPass(now, beats);
    this.composeExits(pass);
    const rising = this.risingColours(pass);
    const shared = this.composeLeaving(pass, rising);
    this.composePlaying(pass, rising, shared);
    // The motion layer (engine/motion.ts, T25): a position for every installed moving head, on every frame — who
    // claims it (looks, raw pan/tilt, manual), where its rest is, and how it glides there from what was really sent.
    this.motion.place(pass.frame, now, beats, run, pass.errors);
    this.composeLevels(pass);
    // Manual colours use the looks' brightness, including fadeable tracks in their final paint order.
    this.colours.apply(pass.frame, now, this.settings.looksMerge, rememberManual);
    pass.errors.push(...this.venue.toDmx(pass.frame, buffers, wheels, { now, merge: this.settings.looksMerge }));
    this.applyChannelFaders(buffers, pass.doses);
    return pass.errors;
  }

  /** Fades that ended in real time go (not at a sampled future instant: strictBounds() must change nothing). */
  private dropEndedFades(): void {
    const real = this.now();
    for (const [id, r] of this.releasing) if ((real - r.stopTime) / 1000 >= r.exitFade) this.releasing.delete(id);
    for (const [id, c] of this.crossfades) if (real >= Math.max(c.t0 + c.tIn * 1000, ...c.outgoing.map((o) => o.t + o.dur * 1000))) this.crossfades.delete(id);
    // a shared sheet lasts as long as the crossfade it is shared with, for a look still playing or leaving through its own
    for (const [id, other] of this.sharedSheet) if (!this.crossfades.has(other) || !(this.active.has(id) || this.crossfades.has(id))) this.sharedSheet.delete(id);
  }

  /** A frame to compose at `now`: who doses what (one snapshot, dropped with the frame) and the fixtures whose tracks are enabled. */
  private startPass(now: number, beats: number): ComposePass {
    const lookChannels = new Map<string, Map<number, RawWrite[]>>();
    const doses = this.doses();
    const trackFixtures = new Map<string, (offset: number) => boolean>();
    const trackColours = new Map<string, Set<number>>();
    for (const f of this.venue.installed()) {
      const r = this.venue.resolve(f.id);
      if ("error" in r || !r.tracks) continue;
      trackFixtures.set(f.id, verbatimOffsets(r));
      trackColours.set(f.id, new Set([...r.heads.values()].flatMap((c) => Object.values(c))));
    }
    return { now, beats, frame: emptyFrame(), errors: [], doses, lookChannels, trackFixtures, trackColours, reachesTracks: new Map(), ranks: new Map(), full: new Map(), wheelAttack: new Map(), full1: new WeakSet(), rawSkip: new Map() };
  }

  /** The looks fading out on exit, first: under every other. */
  private composeExits(pass: ComposePass): void {
    const { now, frame } = pass;
    for (const [id, r] of this.releasing) {
      const t = exitProgress(r, now);
      if (t >= 1) continue;
      // the exit fade composes with an entry still running (a look stopped mid-rise), like the colours read it
      const w = (1 - ease(t)) * r.player.entryWeight(now);
      mergeColors(frame.colors, this.withoutTracks(pass, this.paints(pass, this.colorsOf(pass, r.look, r.player, 1 - ease(t)), w, r.look, r.player, `exit:${id}`)), this.settings.looksMerge);
      // the weight it had when stopped: on the fixtures with tracks, a look leaving keeps only the channels it held then
      this.rawOf(pass, r.look, r.player, w, `exit:${id}`, r.shared !== undefined && this.crossfades.has(r.shared) ? { sheet: this.trackSheet(r.shared) } : undefined, r.player.entryWeight(r.stopTime));
    }
  }

  /** The colours of the playing looks that come in through a crossfade, at the weight they have risen to: what the looks leaving under them share. */
  private risingColours(pass: ComposePass): Map<Crossfade, FrameColors> {
    const ownOf = new Map<Crossfade, FrameColors>();
    for (const { look, player } of this.active.values()) {
      const x = this.crossfades.get(look.id);
      if (x) ownOf.set(x, this.colorsOf(pass, look, player, this.inWeight(x, pass.now)));
    }
    return ownOf;
  }

  /**
   * The looks leaving under an incoming look (docs/specs/engine-effects-timing.md, « Fondu enchaîné »): their weights
   * add up on one sheet; what is on the fixtures the incoming look paints waits to share them with it (returned, by
   * crossfade), the rest goes under the active looks like the looks fading out on exit.
   */
  private composeLeaving(pass: ComposePass, rising: ReadonlyMap<Crossfade, FrameColors>): Map<Crossfade, WeightedColors> {
    const { now, frame } = pass;
    const shared = new Map<Crossfade, WeightedColors>();
    for (const [key, x] of this.crossfades) {
      let leaving: WeightedColors = new Map();
      for (const o of x.outgoing) {
        const w = this.outWeight(o, now);
        if (w <= 0) continue; // gone: it would only paint black over the others
        leaving = addWeighted(leaving, weighted(this.withoutTracks(pass, this.paints(pass, this.colorsOf(pass, o.look, o.player, w), w * o.player.entryWeight(now), o.look, o.player, `x:${key}`)), w));
        const whole = w * o.player.entryWeight(now);
        this.rawOf(pass, o.look, o.player, whole, `x:${key}`, { sheet: this.trackSheet(key), ...(o.left ? { leaving: { weight: whole * o.left.share, rank: o.left.rank, ...(o.left.sheet ? { sheet: o.left.sheet } : {}) } } : {}) }, o.start * o.player.entryWeight(o.t));
      }
      const { inside, outside } = splitByShown(leaving, rising.get(x) ?? emptyFrame().colors);
      shared.set(x, inside);
      mergeColors(frame.colors, settle(outside), this.settings.looksMerge);
    }
    return shared;
  }

  /** The looks playing, last: on top. One coming in over others (a crossfade) shares their sheet on the fixtures it paints. */
  private composePlaying(pass: ComposePass, rising: ReadonlyMap<Crossfade, FrameColors>, shared: ReadonlyMap<Crossfade, WeightedColors>): void {
    const { now, frame } = pass;
    for (const { look, player } of this.active.values()) {
      const x = this.crossfades.get(look.id);
      // a look rising on its own rises with its entry fade, like its colours; one coming in over another
      // (a crossfade) carries the crossfade's weight
      // a look resumed mid-rise under a crossfade keeps rising: its own entry composes with the crossfade's weight
      const inW = x ? this.inWeight(x, now) : 1;
      const w = inW * player.entryWeight(now);
      // started again while it was leaving (from > 0): what it still had there fades at the rank it had, the rest rises at its new one
      const risen = x && x.from < 1 ? (inW - x.from) / (1 - x.from) : 1;
      const leaving = x?.rank === undefined ? undefined : { weight: x.from * (1 - risen) * player.entryWeight(now), rank: x.rank, ...(x.apart ? { sheet: `was:${look.id}` } : {}) };
      const sheet = x ? `x:${look.id}` : `look:${look.id}`;
      this.rawOf(pass, look, player, w, sheet, x || this.sharedSheet.has(look.id) ? { sheet: this.sharedSheet.has(look.id) ? this.trackSheet(look.id) : sheet, ...(leaving ? { leaving } : {}) } : undefined);
      const colors = x
        ? settle(addWeighted(shared.get(x)!, weighted(this.withoutTracks(pass, this.paints(pass, rising.get(x)!, w, look, player, `x:${look.id}`)), inW)))
        : this.withoutTracks(pass, this.paints(pass, this.colorsOf(pass, look, player, 1), w, look, player, `look:${look.id}`));
      mergeColors(frame.colors, colors, this.settings.looksMerge);
    }
  }

  /**
   * The intensity of every fixture, the looks' raw channels collected with their weight (the venue's pass classifies and
   * emits them, by address even without a definition), and the layers of the fixtures with tracks in launch order.
   */
  private composeLevels(pass: ComposePass): void {
    const { frame, doses } = pass;
    for (const f of this.venue.fixtures.list()) frame.intensity.set(f.id, this.intensityOf(f.id, doses.index));
    frame.raw = pass.lookChannels;
    // a fixture with tracks stacks its looks as they were launched: one leaving keeps its place while it fades
    for (const layers of frame.tracks.values()) layers.sort((a, b) => pass.ranks.get(a)! - pass.ranks.get(b)!);
    // and is lit at rest where a channel fader holds one of its colours up (applyChannelFaders): its dimmer then composes
    // from full, not from black, or that colour would go dark when a look comes in (venue/tracks.ts composeTracks)
    if (pass.trackFixtures.size)
      for (const fader of this.liveFaders()) {
        const travel = this.faderTravel(fader);
        for (const c of fader.channels) {
          if (frame.lit.has(c.fixture) || !pass.trackColours.get(c.fixture)?.has(c.offset)) continue;
          const own = doses.faderValue(fader, travel, c.fixture, c.offset);
          if (!own.doses && faderByte(own.level) > 0) frame.lit.add(c.fixture);
        }
      }
  }

  /**
   * Channel faders: highest takes precedence with the show, like QLC+ level sliders — except on the master dimmer of a
   * colour fixture, which the show holds at full (the DCAs dose it, docs/specs/groups-masters.md): there the fader doses
   * it too (at 0 the fixture is dark), several faders on one dimmer by the highest. A lamp's dimmer (a dimmer pack) is
   * its light: the fader raises it. On a light channel (a dimmer, a colour) held by the highest, what the show sends
   * there first follows the DCAs the faders are linked to (a look writing a fader's channel follows its DCA, T35); the
   * fader's own value follows its DCA, and on the channel carrying the light the grand master and the DCAs covering the
   * fixture (« tout baisse »), each DCA once (Doses.faderValue, which dmx.explain reads too).
   */
  private applyChannelFaders(buffers: Uint8Array[], doses: Doses): void {
    const dimmerDoses = new Map<Uint8Array, Map<number, number>>();
    const highest = new Map<Uint8Array, Map<number, number>>();
    const showDosed = new Map<Uint8Array, Set<number>>();
    for (const fader of this.liveFaders()) {
      const travel = this.faderTravel(fader);
      for (const c of fader.channels) {
        const f = this.venue.fixtures.get(c.fixture);
        const buf = f && buffers[f.universe - 1];
        const index = f ? f.address - 1 + c.offset : -1;
        if (!buf || index < 0 || index >= 512 || this.venue.absent.has(c.fixture)) continue;
        const own = doses.faderValue(fader, travel, c.fixture, c.offset);
        if (own.doses) {
          const dosed = dimmerDoses.get(buf) ?? new Map<number, number>();
          dimmerDoses.set(buf, dosed.set(index, Math.max(dosed.get(index) ?? 0, own.level)));
          continue;
        }
        // the show's byte is dosed once per slot, before any fader takes the highest there (twins on one address share it)
        const done = showDosed.get(buf) ?? new Set<number>();
        showDosed.set(buf, done);
        if (!done.has(index)) {
          done.add(index);
          const k = doses.index.product(doses.showDcas(c.fixture, c.offset, buf[index]));
          // a byte is whole: rounded here as toDmx rounds every byte it writes
          if (k !== 1) buf[index] = Math.round(buf[index]! * k);
        }
        // rounded to a byte like any value sent; the highest is taken on bytes
        const value = faderByte(own.level);
        const top = highest.get(buf) ?? new Map<number, number>();
        highest.set(buf, top.set(index, Math.max(top.get(index) ?? 0, value)));
      }
    }
    for (const [buf, top] of highest) for (const [index, value] of top) if (buf[index]! < value) buf[index] = value;
    for (const [buf, dosed] of dimmerDoses) for (const [index, level] of dosed) buf[index] = Math.round(buf[index]! * level);
  }

  /** Removes the fixtures with tracks from a look's colours, in place (after `paints`, which must still see them: the wheel). */
  private withoutTracks<M extends Map<string, unknown>>(pass: ComposePass, colors: M): M {
    if (pass.trackFixtures.size) for (const f of pass.trackFixtures.keys()) colors.delete(f);
    return colors;
  }

  /** Whether a look's canvas reaches a fixture with tracks: only then is it painted at full for them. */
  private touchesTracks(pass: ComposePass, canvas: string): boolean {
    let hit = pass.reachesTracks.get(canvas);
    if (hit === undefined) {
      try {
        hit = this.venue.cellTargets(canvas).some((cell) => cell.some((t) => pass.trackFixtures.has(t.fixture)));
      } catch {
        hit = false; // an unknown canvas paints nothing (told by the look's own colours)
      }
      pass.reachesTracks.set(canvas, hit);
    }
    return hit;
  }

  /**
   * A look on the fixtures with tracks, as one layer each (venue/tracks.ts): what it paints there at full (atFull,
   * its exclusions taken out), its raw channels but pan/tilt, the weight and sheet of its raw writes, and the level
   * its groups give it per light channel (Doses.lookLevel, T35: not by those already dosing the fixture).
   */
  private layerOf(pass: ComposePass, look: Look, player: LookPlayer, weight: number, sheet: string, row: readonly number[] | undefined, rank = this.launchOrder.get(player) ?? 0, leftFrom?: number): void {
    const { doses, frame, trackFixtures } = pass;
    const painted = this.touchesTracks(pass, look.canvas) ? this.atFull(pass, look, player) : undefined;
    const excluded = painted ? this.excludedFrom(look) : new Set<string>();
    const raw = new Map<string, Map<number, number>>();
    const skipped = this.rawSkipped(look, row, pass);
    if (row) look.channels?.targets.forEach((t, k) => {
      const verbatim = trackFixtures.get(t.fixture);
      if (!verbatim || verbatim(t.offset) || skipped?.has(k)) return;
      raw.set(t.fixture, (raw.get(t.fixture) ?? new Map<number, number>()).set(t.offset, row[k] ?? 0));
    });
    const included = doses.isIncluded(look.id);
    const queued = this.active.get(look.id)?.player !== player;
    for (const f of trackFixtures.keys()) {
      const colors = excluded.has(f) ? undefined : painted?.get(f);
      const own = raw.get(f);
      if (!colors && !own) continue;
      let level: Map<number, number> | undefined;
      const light = included ? doses.light(f) : undefined;
      if (light)
        for (const o of [...light.dimmers, ...light.colours]) {
          const l = doses.lookLevel(look.id, f, o);
          if (l !== 1) (level ??= new Map()).set(o, l);
        }
      const layer: TrackLayer = { ...(queued ? { queued } : {}), ...(queued && leftFrom !== undefined ? { leftFrom } : {}), ...(look.dimmerAlone === "dark" ? { darkAlone: true } : {}), ...(colors && look.fixtureColour?.[f] === "off" ? { off: true } : {}), look: look.id, sheet, weight, raw: own ?? new Map(), ...(colors ? { colors } : {}), ...(level ? { level } : {}) };
      pass.ranks.set(layer, rank);
      const stack = frame.tracks.get(f);
      if (stack) stack.push(layer);
      else frame.tracks.set(f, [layer]);
    }
  }

  /** The raw row a look plays now (its player: the playing one, else the one leaving), or undefined. */
  private rawRowNow(look: Look, player = this.active.get(look.id)?.player ?? [...this.releasing.values(), ...[...this.crossfades.values()].flatMap((x) => x.outgoing)].find((x) => x.look.id === look.id)?.player): readonly number[] | undefined {
    const ch = look.channels;
    if (!ch || !player) return undefined;
    const step = player.rawStep(this.now(), this.tempo.state().beats, ch.steps.length, ch.syncColorSteps);
    return step === undefined ? undefined : ch.steps[step];
  }

  /**
   * The raw channels a look's colour choices take out (look.fixtureColour, by index in `channels.targets`): on a fixture
   * it turns off, its dimmers and colour channels (levels, colour wheel); on one it leaves to the other looks, its colour
   * channels. Its machine channels (gobo, prism, pan/tilt…) stay. Undefined when it makes no such choice.
   */
  private rawSkipped(look: Look, row: readonly number[] | undefined, pass?: ComposePass): ReadonlySet<number> | undefined {
    if (!look.fixtureColour || !look.channels || !row) return undefined;
    if (pass?.rawSkip.has(row)) return pass.rawSkip.get(row);
    const found = this.rawSkippedNow(look, row);
    pass?.rawSkip.set(row, found);
    return found;
  }

  private rawSkippedNow(look: Look, row: readonly number[]): ReadonlySet<number> | undefined {
    if (!look.channels) return undefined;
    let cells: { fixture: string }[][];
    try {
      cells = this.venue.cellTargets(look.canvas);
    } catch {
      return undefined; // an unknown canvas: no choice applies
    }
    const off = fixturesChosen(look, "off", cells);
    const others = fixturesChosen(look, "others", cells);
    const out = new Set<number>();
    look.channels.targets.forEach((t, k) => {
      if (!off.has(t.fixture) && !others.has(t.fixture)) return;
      const kind = this.venue.lightChannel(t.fixture, t.offset, row[k] ?? 0);
      if (kind === "colour" || (kind === "dimmer" && off.has(t.fixture))) out.add(k);
    });
    return out.size ? out : undefined;
  }

  /**
   * A look's raw channels, by fixture then offset (`ComposePass.lookChannels`), and its layers on the fixtures with
   * tracks. `tracks`: on those fixtures, the sheet when it is not the raw writes' own (a crossfade sharing another's,
   * sharedSheet), and `leaving`: the part of a look started again while it left that still lies at the rank it had —
   * the rest of its weight is laid at its new rank, in the same sheet (venue/tracks.ts overSheets keeps their mean),
   * or in a sheet of its own (`leaving.sheet`) when the look released others as it came back.
   */
  private rawOf(pass: ComposePass, look: Look, player: LookPlayer, weight: number, sheet: string, tracks?: { sheet: string; leaving?: { weight: number; rank: number; sheet?: string } }, leftFrom?: number): void {
    const { now, beats, doses, lookChannels, trackFixtures } = pass;
    const channels = look.channels;
    const step = channels ? player.rawStep(now, beats, channels.steps.length, channels.syncColorSteps) : undefined;
    const row = channels && step !== undefined ? (channels.steps[step] ?? []) : undefined;
    if (trackFixtures.size) {
      const left = tracks?.leaving;
      if (left && left.weight > 0) this.layerOf(pass, look, player, left.weight, left.sheet ?? tracks.sheet, row, left.rank, leftFrom);
      this.layerOf(pass, look, player, weight - (left?.weight ?? 0), tracks?.sheet ?? sheet, row, undefined, leftFrom);
    }
    if (!look.channels || !row) return;
    const included = doses.isIncluded(look.id);
    const rank = this.launchOrder.get(player) ?? 0;
    const queued = this.active.get(look.id)?.player !== player;
    const skipped = this.rawSkipped(look, row, pass);
    look.channels.targets.forEach((t, k) => {
      if (skipped?.has(k)) return;
      // a fixture with tracks keeps only its raw pan/tilt and offsets past its mode here (verbatim): the rest rides on its layers
      const verbatim = trackFixtures.get(t.fixture);
      if (verbatim && !verbatim(t.offset)) return;
      const byOffset = lookChannels.get(t.fixture) ?? new Map<number, RawWrite[]>();
      const level = included ? doses.lookLevel(look.id, t.fixture, t.offset) : 1;
      byOffset.set(t.offset, [...(byOffset.get(t.offset) ?? []), { value: row[k] ?? 0, weight, look: look.id, sheet, rank, queued, ...(look.dimmerAlone === "dark" ? { darkAlone: true } : {}), ...(level === 1 ? {} : { level }) }]);
      lookChannels.set(t.fixture, byOffset);
    });
  }

  /**
   * Notes the fixtures a look paints with the weight its colours carry: they dose themselves (venue.toDmx, the machine
   * fade). Not those it paints on their accent heads only (a halo): that is no full colour of the fixture.
   */
  private paints(pass: ComposePass, colors: FrameColors, weight: number, look: Look, player: LookPlayer, sheet: string): FrameColors {
    const { frame } = pass;
    // who paints each fixture, in the order the looks are laid: the black of a look turning it off (look.fixtureColour « off »)
    // is told apart from a colour, and wins its dimmer and shutter only once at full weight and on top (venue offWins)
    for (const [f, heads] of colors) {
      const order = frame.paintOrder.get(f) ?? [];
      const turnsOff = look.fixtureColour?.[f] === "off";
      order.push({ look: look.id, heads: [...heads.keys()], turnsOff, off: turnsOff && weight >= 1, positive: [...heads.values()].some((c) => Object.values(c).some((v) => (v ?? 0) > 0)) });
      frame.paintOrder.set(f, order);
    }
    for (const [f, heads] of colors) {
      if (!this.venue.lightsBody(f, heads.keys())) continue;
      const byLook = frame.painted.get(f) ?? new Map<string, number>();
      frame.painted.set(f, byLook.set(look.id, Math.max(byLook.get(look.id) ?? 0, Math.max(0, weight))));
      // a lamp's colour wheel follows one look: which look paints what, on which sheet, and its colour at full
      if (this.venue.hasWheel(f)) {
        const attack = this.wheelAttackOf(pass, look, player);
        const hues = attack?.get(f) ?? (pass.full1.has(colors) && weight >= 1 ? heads : (this.atFull(pass, look, player).get(f) ?? heads));
        frame.paintedBy.set(f, [...(frame.paintedBy.get(f) ?? []), { look: look.id, sheet, heads, hues }]);
      }
    }
    return colors;
  }

  /**
   * Paint both variants of an auto-white look and let the resolved head choose its emitter mix; the fixtures it turns
   * off (look.fixtureColour « off ») painted black last, whatever the step gave them.
   */
  private paintLook(look: Pick<Look, "canvas" | "fixtureColour">, step: Step, rgbw?: Step): FrameColors {
    const sheet = emptyFrame();
    this.venue.paintCanvas(sheet, look.canvas, step);
    this.venue.followAccents(sheet.colors);
    if (rgbw) {
      const alternate = emptyFrame();
      this.venue.paintCanvas(alternate, look.canvas, rgbw);
      this.venue.followAccents(alternate.colors);
      this.venue.useRgbwColors(sheet.colors, alternate.colors);
    }
    if (look.fixtureColour) this.venue.paintOff(sheet.colors, fixturesChosen(look, "off", this.venue.cellTargets(look.canvas)));
    return sheet.colors;
  }

  /** During an attack, only a lamp wheel reads the discrete hues. */
  private wheelAttackOf(pass: ComposePass, look: Look, player: LookPlayer): FrameColors | null {
    let hues = pass.wheelAttack.get(player);
    if (hues === undefined) {
      const step = player.wheelAttackState(pass.now, pass.beats);
      hues = step ? this.paintLook(look, step) : null;
      pass.wheelAttack.set(player, hues);
    }
    return hues;
  }

  /**
   * What a look paints at full, before its fades and its masters: a colour wheel pre-positions on it while the light is
   * still dark. Painted once per look and frame (`ComposePass.full`) for fixtures with tracks or a wheel.
   */
  private atFull(pass: ComposePass, look: Look, player: LookPlayer): FrameColors {
    let own = pass.full.get(player);
    if (!own) {
      const { now, beats } = pass;
      try {
        own = this.paintLook(look, player.state(now, beats), look.autoWhite ? player.state(now, beats, true) : undefined);
      } catch {
        own = new Map(); // told once already, by the look's own colours
      }
      pass.full.set(player, own);
    }
    return own;
  }

  /**
   * A look's colours on its own sheet, scaled by `fade` and, fixture by fixture, by the masters of the groups
   * including it (lookLevelOn: not by those already dosing the fixture), its exclusions taken out.
   */
  private colorsOf(pass: ComposePass, look: Look, player: LookPlayer, fade: number): FrameColors {
    const { doses, now, beats } = pass;
    const step = (rgbw = false): Step => {
      const rendered = player.render(now, beats, rgbw);
      return fade < 1 ? rendered.map((c) => (c ? scaleColor(c, fade) : c)) : rendered;
    };
    let own: FrameColors;
    try {
      own = this.paintLook(look, step(), look.autoWhite ? step(true) : undefined);
    } catch (err) {
      pass.errors.push((err as Error).message);
      return new Map();
    }
    for (const f of this.excludedFrom(look)) own.delete(f);
    // Dose after white extraction so a DCA linked to one emitter still controls that emitter.
    let dosed = false;
    if (doses.isIncluded(look.id)) for (const [f, heads] of own) dosed = this.doseLookColours(doses, look.id, f, heads) || dosed;
    if (fade >= 1 && !dosed) pass.full1.add(own);
    return own;
  }

  /** The master dimmer of a colour fixture, which the show holds at full and the DCAs dose (not a lamp's, nor one no colour paints): a channel fader on it doses it. */
  dosesDimmer(fixtureId: string, offset: number): boolean {
    const r = this.venue.resolve(fixtureId);
    return !("error" in r) && !r.levelDimmer && r.dimmers.includes(offset);
  }

  /**
   * What holds over the whole output, after the DMX console's forced channels (docs/specs/rules-
   * limits.md): forcing a channel overrides the show and the ordinary rules, never a locked one —
   * the venue's hardware limits hold whoever writes the channel; and no moving head lights a zone
   * it may not point into (the lectern), whoever aimed it, while its beam crosses that zone.
   */
  guard(buffers: Uint8Array[]): void {
    this.store.assertAvailable();
    this.guardOutput(buffers);
    // what the heads are really sent, after the console and the limits above: where the motion layer starts from on the next frame
    this.motion.noteSent(buffers);
  }

  private guardOutput(buffers: Uint8Array[]): void {
    // a voluntary reset sends its value over the show and the console, the protection lifted on those slots (mask)
    for (const [universe, slots] of this.resetSlots()) {
      const buf = buffers[universe - 1];
      if (buf) for (const [index, value] of slots) buf[index] = value;
    }
    // a head under a hard lock (T26) does not move, whoever writes its pan/tilt but the DMX console (decision Q4)
    this.motion.frozen.freezeHard(buffers);
    // the useful stops (T8) hold over whatever wrote pan/tilt after the motion layer, but the DMX console
    this.motion.boundToStops(buffers);
    const rules = this.rulesInForce();
    const locked = rules.filter((r) => r.locked);
    if (locked.length) this.lastClamps.push(...this.mask(buffers, locked, this.guardHoldSince));
    // motion and machines, once a frame and over everything (forced channels too): pan/tilt speed, steady channels
    if (rules.some((r) => r.maxDegPerSecond || r.steadySeconds)) {
      const now = this.now();
      const zoneById = this.zoneLookup();
      for (const f of this.venue.installed()) {
        const r = this.venue.resolve(f.id);
        const buf = buffers[f.universe - 1];
        if ("error" in r || !buf) continue;
        this.lastClamps.push(...applySpeeds(rules, r, buf, now, this.speedSamples, zoneById), ...applySteady(rules, r, buf, now, this.steady, zoneById));
      }
    }
    // a zone is open while one of the looks allowed into it plays
    const playing = new Set(this.activeLooks());
    const noAim = this.zones.list().filter((z) => z.noAim && !z.allowLooks.some((l) => playing.has(l)));
    if (!noAim.length) return;
    for (const f of this.venue.installed()) {
      const r = this.venue.resolve(f.id);
      const buf = buffers[f.universe - 1];
      if (!f.position || "error" in r || !buf || (!r.pan && !r.tilt)) continue;
      const d = this.venue.pointingOf(r, buf);
      const zone = noAim.find((z) => beamCrosses(f.position!, d, z));
      if (!zone) continue;
      // its dimmer, or its colours when it has none
      const offsets = r.dimmers.length ? r.dimmers : [...r.heads.values()].flatMap((h) => Object.values(h));
      for (const off of offsets) {
        const i = f.address - 1 + off;
        if (!buf[i]) continue;
        this.lastClamps.push({ fixture: f.id, channel: r.mode.channels[off] ?? String(off), from: buf[i]!, to: 0, rule: `zone:${zone.id}` });
        buf[i] = 0;
      }
    }
  }

  /** The zone each fixture stands in (by its position), for rules scoped to a zone. */
  private zoneLookup(): (id: string) => string | undefined {
    const zones = this.zones.list();
    return (id: string) => {
      const f = this.venue.fixtures.get(id);
      return f ? zoneOf(f, zones)?.id : undefined;
    };
  }

  /** A single requested byte under the installed fixture's static rules, using a private frame and
   * a copy of Reset's last safe values. Timed rules, console parks, motion and blackout remain live-only. */
  simulateChannel(fixture: ResolvedFixture, offset: number, value: number, output: Uint8Array): { staticValue: number; clamps: Clamp[] } {
    const buffer = Uint8Array.from(output);
    const index = fixture.patch.address - 1 + offset;
    buffer[index] = value;
    const rules = this.rulesInForce();
    const clamps = applyRules(rules.filter(rule => !isBuiltinRule(rule.id)), fixture, buffer, this.zoneLookup(), "steps");
    if (rules.some(rule => rule.id === RESET_RULE_ID)) clamps.push(...holdAtRest(fixture, buffer, new Map(this.atRest)));
    return { staticValue: buffer[index]!, clamps: clamps.filter(clamp => clamp.channel === fixture.mode.channels[offset]) };
  }

  /** Since when each channel bound by a duration rule has been above its level (rules.ts, applyHolds). */
  private readonly holdSince = new Map<string, number>();
  /**
   * The guard's own memory of the locked duration bounds: it reads a channel after the render's pass held it, then after
   * the console, and a value the render held must not start the render's count again, nor the show's value the guard's.
   */
  private readonly guardHoldSince = new Map<string, number>();
  /** Last pan/tilt sent per axis (applySpeeds), and last value per steady channel (applySteady). */
  private readonly speedSamples = new Map<string, { v: number; t: number }>();
  private readonly steady = new Map<string, { v: number; t: number }>();

  /** Last value of each Reset channel outside its maintenance ranges, per DMX slot: where the protection holds it (holdAtRest). */
  private readonly atRest = new Map<string, number>();

  /**
   * Applies rules to every fixture's channels in the buffers, durations included; what they bounded.
   * The built-in Reset protection comes last (a venue's « max 199 » may land in a Reset range) and
   * holds at rest rather than at the nearest value; a voluntary reset lifts it on its slots, for
   * every fixture sharing them.
   */
  private mask(buffers: Uint8Array[], rules: Rule[], holdSince: Map<string, number>): Clamp[] {
    const clamps: Clamp[] = [];
    if (!rules.length) return clamps;
    const now = this.now();
    const zoneById = this.zoneLookup();
    const ordinary = rules.filter((x) => x.id !== RESET_RULE_ID);
    const protect = ordinary.length !== rules.length;
    const lifted = protect ? this.resetSlots(now) : new Map<number, Map<number, number>>();
    // not the absent fixtures: their channel layout would bound an installed fixture sharing their addresses
    const fixtures = this.venue.installed().flatMap((f) => {
      const r = this.venue.resolve(f.id);
      const buf = buffers[f.universe - 1];
      return "error" in r || !buf ? [] : [{ f, r, buf }];
    });
    for (const { r, buf } of fixtures) clamps.push(...applyRules(ordinary, r, buf, zoneById), ...applyHolds(ordinary, r, buf, now, holdSince, zoneById));
    // after every ordinary rule of every fixture: one sharing the slot may write it after this one's turn
    if (protect) for (const { f, r, buf } of fixtures) clamps.push(...holdAtRest(r, buf, this.atRest, (index) => lifted.get(f.universe)?.has(index) ?? false));
    return clamps;
  }
}

/** What the type grouping proposal reads of a group. */
const existingGroup = (g: Group): ExistingGroup => ({ id: g.id, name: g.name, fixtures: g.members.fixtures, groups: g.members.groups, ...(g.selector ? { selector: g.selector } : {}) });
