/**
 * The motion layer (docs/specs/engine-effects-timing.md, « Couche Mouvement », T25): one place that says,
 * for each moving head and each axis, who may place it, where it goes and how it gets there.
 *
 * - **Who**: a fixed stack, strongest first — hard lock, manual, soft lock, target, looks, then the
 *   bottom (rest, or hold after a Panic). Inside a layer the claim launched last wins. Resolved per axis:
 *   a claim may give only the pan or only the tilt, the other axis comes from below.
 * - **Where**: the winning claim gives a logical position (0..1 of the travel, 0.5 = centre): a fixed
 *   base, a named position (T32), a 3D point aimed per head (T24, T27), plus an optional Move FX shape
 *   around that base. A head nobody claims glides to its **rest** position (set per head in the show,
 *   centre by default). A claim that cannot place a head (point out of reach, unknown position) keeps it
 *   where it is: it does not fall through to the layer below (R14).
 * - **How**: whenever the owner of an axis changes, the axis glides from the position really sent
 *   (read back after the guard) to the new owner's, never a jump: a cubic leaving at the speed the head
 *   had and landing at rest (engine/hermite.ts), over a duration fixed when the transition starts.
 *   The same owner glides too when its named position is readjusted (`rev`, T32) or when it places a head it held.
 *
 * Pure: no clock, no venue. The caller gives the time, the tempo and what was sent; `resolveMotion`
 * never mutates its state, it returns the next one (sampling future frames, `strictBounds`, must not
 * change anything: only the real render keeps `next`).
 */
import { hermiteAt, hermiteSpeed, maxStartSpeed, type Hermite } from "./hermite.js";
import { DEFAULT_MOVE_FADE, movePosition, type Move, type MoveFade, type Position } from "./move.js";

export type Axis = "pan" | "tilt";
export const AXES: readonly Axis[] = ["pan", "tilt"];

/** The layers a claim belongs to, strongest first. A named position recalled directly (T32) is manual. */
export type MotionLayer = "manual" | "target" | "look";
/** Who holds an axis: a claim layer, a lock (T26), the hold left by a Panic, or the head's rest position. */
export type AxisLayer = "lock" | MotionLayer | "hold" | "rest";
export type LockLevel = "off" | "soft" | "hard";
/** What an axis does when its owner changes (T5 « Pistes fondables », `ResolvedTracks.motion`). */
export type AxisMode = "glide" | "cut";

/** Tempo used to turn beats into time when none is known (a non-positive or non-finite BPM). */
export const FALLBACK_BPM = 120;
export const CENTRE: Readonly<Position> = { pan: 0.5, tilt: 0.5 };

/**
 * Milliseconds for a `MoveFade` at `bpm`. Read once, when a transition starts: a tempo change during a
 * transition does not stretch it (a head never speeds up or turns back because the tempo moved).
 * A negative or non-finite duration is a cut.
 */
export function motionDurationMs(d: MoveFade, bpm: number): number {
  const tempo = Number.isFinite(bpm) && bpm > 0 ? bpm : FALLBACK_BPM;
  const ms = "seconds" in d ? d.seconds * 1000 : (d.beats * 60_000) / tempo;
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

/** Where a claim centres its heads. */
export type MotionBase =
  /** Normalised; one axis alone claims that axis only (a raw pan or tilt channel of an imported scene, a MIDI CC). */
  | { kind: "fixed"; pan?: number; tilt?: number }
  /** A named position (T32), resolved per head through `ctx.presetOf`. */
  | { kind: "preset"; id: string }
  /** A 3D point (T24 target, T27 zone), aimed per head through `ctx.aim`. */
  | { kind: "point"; x: number; y: number; z: number }
  /**
   * Both axes held where the head is when the claim takes it over (a look « Ne pas bouger les lyres », T26): the claim
   * owns the axes at its layer and places nothing, like a lock or a Panic hold. With a `reason` (a path stop the head
   * cannot reach, a zone gone, T28): held the same way, and the reason said as the axes' error (the pads, position.list).
   */
  | { kind: "hold"; reason?: string };

/** A Move FX shape drawn around the base: `cycles` since the look started (the look's own cadence). */
export interface MotionShape {
  move: Move;
  cycles: number;
}

export interface MotionClaim {
  /**
   * "manual", "target:<id>", "look:<id>". A transition watches the owner **and** the order (`claimKey`):
   * the same claim moving (a shape turning, the pad followed) is no new transition, a relaunch is.
   */
  owner: string;
  layer: MotionLayer;
  /** Inside a layer, later wins: the launch order (a look launch, a manual command — one counter). */
  order: number;
  /** A shared sub-look claims above its parents without changing the identity of its running motion. */
  priority?: number;
  /** Heads claimed, in row order: index and count feed the shape (spread, fan, wings). */
  heads: readonly string[];
  /** Absent: the shape's own centre. A claim with neither base nor shape claims nothing. */
  base?: MotionBase;
  shape?: MotionShape;
  /** How this claim takes a head over (`look.move.fade`); absent: `moveFade`. `{ seconds: 0 }` = direct (the pad, R8). */
  fade?: MoveFade;
  /** Its position changes by itself without a shape: a look's raw pan/tilt over steps that write other bytes. */
  animated?: true;
  /**
   * The revision of what its base reads (a named position, T32): when it changes under the same owner, the axis glides
   * to the new value over the show's `moveFade` (never `fade`: a look cutting in still glides on a readjustment).
   */
  rev?: string;
  /**
   * Heads that entered this claim after it was launched (a named position followed by a look that now covers them,
   * T32): taking one over glides over the show's `moveFade`, never `fade` (decision P1: a head never jumps).
   */
  late?: readonly string[];
}

/** What the layer does not store: named positions, targets and aiming stay in their own objects. */
export interface MotionContext {
  /**
   * A named position (T32) for `head`: its pan/tilt, or why it cannot place the head (not covered, a point out of
   * reach), or undefined when no position has that id. `claim`: the claim citing it (a point aims as `aim` does).
   */
  presetOf?: (id: string, head: string, claim: MotionClaim) => Position | { error: string } | undefined;
  /**
   * Position aiming `head` at a point, or null (or why) when the head cannot: out of reach, a no-aim zone, no stage
   * position. `claim`: the claim aiming (a claim with a shape aims from its own last base, not from the position sent).
   */
  aim?: (head: string, point: { x: number; y: number; z: number }, claim: MotionClaim) => Position | null | { error: string };
}

export interface MotionSettings {
  /** Show setting `moveFade`: a claim without its own fade, a release, a return to rest. Absent: 1 s. */
  moveFade?: MoveFade;
  /** Show setting `restPositions`, passed as is: rest position per fixture id; absent: the centre. */
  rest?: Readonly<Record<string, Position>>;
}

export interface MotionInput {
  /** Every installed moving head to resolve: the result is total, a position for each. */
  heads: readonly string[];
  claims: readonly MotionClaim[];
  /** Milliseconds. */
  now: number;
  bpm: number;
  /** The logical position really sent on the previous frame (read back after the guard). */
  sent?: ReadonlyMap<string, Position>;
  settings?: MotionSettings;
  ctx?: MotionContext;
  /** T26 « Figer les lyres »: the effective lock level of a head (show/motion-lock.ts `lockOf`). Absent: off. */
  lock?: (head: string) => LockLevel;
  /**
   * T26: where a locked head is frozen (`motionLock.held`, kept by the runtime: the position sent when it was locked,
   * followed by the pad under a soft lock, read from show.json after a restart). Absent, or an axis not a number:
   * the position sent on the first locked frame.
   */
  heldOf?: (head: string) => Partial<Position> | undefined;
  /** T5 tracks: an unticked axis cuts at a change of owner. Default: glide. */
  axisMode?: (head: string, axis: Axis) => AxisMode;
}

interface AxisState {
  owner: string;
  layer: AxisLayer;
  /** `rankOf` the owner: a change to a weaker owner is a release (the show's default duration). */
  rank: number;
  /** The winning claim's launch order (0 without one): handing back to an older claim of the same layer is a release. */
  order: number;
  /** Last value resolved, at `t`, moving at `v` (per ms, the curve's own speed: 0 outside a transition), towards `target`. */
  value: number;
  target: number;
  t: number;
  v: number;
  /** Transition: from `from` at `t0` over `dur` ms (0: none), leaving at speed `v0`. */
  from: number;
  t0: number;
  dur: number;
  v0: number;
  /** Held value (lock, hold, or a claim in error): frozen at the first held frame. */
  held: number;
  error?: string;
  /** Set by a new Panic on an axis already held: the next frame enters the hold again, on the position sent then. */
  refreeze?: true;
  /** The axis is held (lock, hold, a claim in error): a frame that places it again glides from where it is held. */
  frozen?: true;
  /** The winning claim's `rev` (T32): a new one under the same owner is a readjustment, glided. */
  rev?: string;
}

interface HeadState {
  pan?: AxisState;
  tilt?: AxisState;
  /** Claims released on this head (`claimKey`): ignored until they stop claiming it. */
  released: readonly string[];
  /** Axes held where they are after a Panic, until a claim takes them. */
  holding: Readonly<Record<Axis, boolean>>;
}

/** Opaque per-head state carried from frame to frame. */
export interface MotionState {
  readonly heads: ReadonlyMap<string, HeadState>;
  /** Time of the last frame resolved: a non-finite `now` falls back to it. */
  readonly now?: number;
}

export const emptyMotionState = (): MotionState => ({ heads: new Map() });

/** The claims released on a head (`claimKey`), ignored until they stop claiming it. */
export const releasedOf = (state: MotionState, head: string): readonly string[] => state.heads.get(head)?.released ?? [];

/** Whether a Panic hold still keeps an axis of this head where it is. */
export const isHeld = (state: MotionState, head: string): boolean => {
  const holding = state.heads.get(head)?.holding;
  return !!holding && (holding.pan || holding.tilt);
};

export interface AxisStatus {
  layer: AxisLayer;
  /** One entry per claim still present on this axis (three stacked looks: three entries), strongest first, rest last; released claims are left out. */
  layers: AxisLayer[];
  /** The claim key of each `layers` entry, same order (`owner#order`; "" for the structural lock, hold and rest). */
  claims: string[];
  /** The winning claim's owner; null for rest, hold and lock. */
  owner: string | null;
  position: number;
  /** A transition is running. */
  moving: boolean;
  /** The winning claim moves by itself — a shape that moves (not « fixe »), raw pan/tilt steps — without any transition. */
  animated?: true;
  /** While a transition runs: where it started from, and the milliseconds it still lasts. */
  from?: number;
  remainingMs?: number;
  /** Where the owner asks the axis to be (absent while held: lock, hold, a claim in error). */
  target?: number;
  /** Why the winning claim cannot place the head (the axis is held meanwhile). */
  error?: string;
}

export interface HeadStatus {
  pan: AxisStatus;
  tilt: AxisStatus;
  lock: LockLevel;
  /** Owners that claim the head but are beaten on both axes (« the look X would move it »). */
  masked: string[];
  /** Claims released on this head (`claimKey`), ignored until they stop claiming it. */
  released: string[];
}

export interface MotionResult {
  positions: Map<string, Position>;
  status: Map<string, HeadStatus>;
  next: MotionState;
}

/** A claim's identity for a release: a relaunch (a new order) claims again. */
export const claimKey = (c: Pick<MotionClaim, "owner" | "order">): string => `${c.owner}#${c.order}`;
/** The owner of a claim key: the inverse of `claimKey` on its owner part. */
export const ownerOfClaimKey = (key: string): string => {
  const at = key.lastIndexOf("#");
  return at < 0 ? key : key.slice(0, at);
};

const OWNER_RANK: Record<Exclude<AxisLayer, "lock">, number> = { manual: 1, target: 3, look: 4, hold: 5, rest: 6 };
/** Strength of an axis owner: a hard lock is above the manual layer, a soft one below it. */
const rankOf = (layer: AxisLayer, lock: LockLevel): number => (layer === "lock" ? (lock === "hard" ? 0 : 2) : OWNER_RANK[layer]);
const CLAIM_RANK: Record<MotionLayer, number> = { manual: 0, target: 1, look: 2 };
const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
const NO_HOLD: Readonly<Record<Axis, boolean>> = { pan: false, tilt: false };
/** T26: leaving a lock glides over at least this long, even when `moveFade` is shorter (« relâcher reprend en douceur »). */
export const UNLOCK_MIN_MS = 1000;
/** Beyond this gap between two frames, a transition starts at the new frame rather than at the previous one. */
const MAX_FRAME_GAP = 100;
const finite = (v: number | undefined): v is number => v !== undefined && Number.isFinite(v);

/** Whether a claim places this axis: a shape places both, a fixed base only the axes it gives. */
export function claimsAxis(c: MotionClaim, axis: Axis): boolean {
  if (c.shape) return true;
  if (!c.base) return false;
  return c.base.kind === "fixed" ? c.base[axis] !== undefined : true;
}
const claimsAny = (c: MotionClaim) => AXES.some((a) => claimsAxis(c, a));

/** Rest position of a head: the show's, bounded to the travel, else the centre. */
export function restOf(settings: MotionSettings | undefined, head: string): Position {
  const r = settings?.rest && Object.hasOwn(settings.rest, head) ? settings.rest[head] : undefined;
  return {
    pan: finite(r?.pan) ? clamp01(r.pan) : CENTRE.pan,
    tilt: finite(r?.tilt) ? clamp01(r.tilt) : CENTRE.tilt,
  };
}

type Evaluated = { pos: Partial<Position> } | { error: string };

function evaluate(c: MotionClaim, head: string, ctx: MotionContext | undefined): Evaluated {
  let base: Partial<Position>;
  const b = c.base;
  if (!b) base = {};
  else if (b.kind === "fixed") base = { pan: b.pan, tilt: b.tilt };
  else if (b.kind === "hold") return b.reason === undefined ? { pos: {} } : { error: b.reason };
  else if (b.kind === "preset") {
    const p = ctx?.presetOf?.(b.id, head, c);
    if (!p) return { error: `unknown position « ${b.id} »` };
    if ("error" in p) return { error: p.error };
    base = p;
  } else {
    const p = ctx?.aim?.(head, { x: b.x, y: b.y, z: b.z }, c);
    if (!p) return { error: "point out of reach" };
    if ("error" in p) return { error: p.error };
    base = p;
  }
  let pos: Partial<Position> = base;
  if (c.shape) {
    const { move, cycles } = c.shape;
    const center = { pan: base.pan ?? move.center.pan, tilt: base.tilt ?? move.center.tilt };
    try {
      pos = movePosition({ ...move, center }, cycles, Math.max(0, c.heads.indexOf(head)), c.heads.length);
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  }
  const out: Partial<Position> = {};
  for (const axis of AXES) {
    const v = pos[axis];
    if (v === undefined) continue;
    if (!Number.isFinite(v)) return { error: `${axis} is not a number` };
    out[axis] = clamp01(v);
  }
  return { pos: out };
}

/** Claims on `head`, strongest first; released ones left out. */
function contenders(claims: readonly MotionClaim[], head: string, released: ReadonlySet<string>): MotionClaim[] {
  const indexed = claims
    .map((c, i) => ({ c, i }))
    .filter(({ c }) => c.heads.includes(head) && !released.has(claimKey(c)));
  indexed.sort((a, b) => CLAIM_RANK[a.c.layer] - CLAIM_RANK[b.c.layer] || (b.c.priority ?? b.c.order) - (a.c.priority ?? a.c.order) || b.i - a.i);
  return indexed.map(({ c }) => c);
}

function winnerOf(ranked: readonly MotionClaim[], axis: Axis, lock: LockLevel): MotionClaim | "lock" | undefined {
  if (lock === "hard") return "lock";
  const top = ranked.find((c) => claimsAxis(c, axis));
  if (lock === "soft" && top?.layer !== "manual") return "lock";
  return top;
}

/**
 * The whole stack still present on an axis, not only its winner: the pad can say what another press would release.
 * One entry per claim (a look's raw channels and its move share one key, so one entry): three stacked looks are three
 * entries, and the count drops on every press that releases one of them. Returns the layers and, in the same order, the
 * claim key of each entry (`owner#order`, "" for the structural lock, hold and rest): the press count pops the key on
 * both axes of a head, a layer alone cannot.
 */
function layerStack(ranked: readonly MotionClaim[], axis: Axis, lock: LockLevel, holding: boolean): { layers: AxisLayer[]; claims: string[] } {
  const byKey = new Map<string, AxisLayer>();
  for (const c of ranked) if (claimsAxis(c, axis) && !byKey.has(claimKey(c))) byKey.set(claimKey(c), c.layer);
  type Entry = readonly [AxisLayer, string];
  const claimed: Entry[] = [...byKey].map(([key, layer]) => [layer, key]);
  const bottom: Entry[] = holding ? [["hold", ""], ["rest", ""]] : [["rest", ""]];
  let stack: Entry[];
  if (lock === "hard") stack = [["lock", ""], ...claimed, ...bottom];
  else if (lock === "soft") {
    // Every manual claim stays above the soft lock; every lower claim remains underneath it.
    stack = [...claimed.filter(([layer]) => layer === "manual"), ["lock", ""], ...claimed.filter(([layer]) => layer !== "manual"), ...bottom];
  } else stack = [...claimed, ...bottom];
  return { layers: stack.map(([layer]) => layer), claims: stack.map(([, key]) => key) };
}

/** Who holds one axis this frame, and where it asks the head to be (undefined: stay where it is). */
interface Owner {
  layer: AxisLayer;
  owner: string;
  claim?: MotionClaim;
  target?: number;
  error?: string;
  /** A lock's frozen value (T26 `held`), when the runtime gives one. */
  held?: number;
}

function ownerOf(w: MotionClaim | "lock" | undefined, axis: Axis, holding: boolean, rest: Position, evalOf: (c: MotionClaim) => Evaluated, held: Partial<Position> | undefined): Owner {
  if (w === "lock") {
    const v = held?.[axis];
    return finite(v) ? { layer: "lock", owner: "lock", held: clamp01(v) } : { layer: "lock", owner: "lock" };
  }
  if (w) {
    // a relaunch is a new owner: a shape restarting from its first cycle glides there
    const e = evalOf(w);
    const base = { layer: w.layer, owner: claimKey(w), claim: w };
    return "error" in e ? { ...base, error: e.error } : { ...base, target: e.pos[axis] };
  }
  if (holding) return { layer: "hold", owner: "hold" };
  // a rest position changed in the show is a new owner: the head glides there
  return { layer: "rest", owner: `rest:${rest[axis]}`, target: rest[axis] };
}

interface AxisFrame {
  prev: AxisState | undefined;
  /** Where the head is: sent on the previous frame, else the last value resolved, else its rest. */
  current: number;
  now: number;
  rank: number;
  moveFade: MoveFade;
  bpm: number;
  cut: boolean;
  /** The head is among its claim's `late` heads: taken over over `moveFade`. */
  late: boolean;
}

/**
 * The speed a new transition over `gap` (ms `duration`) leaves at, from the head's speed `v`.
 * Same way: at most 3 × gap / duration, beyond which the cubic passes its target. Turning back
 * (glide.ts brakes the same way): the head first carries on, never past the target it was heading for —
 * `remaining` is how far that still is; with
 * |v0| ≤ √(12 × gap × remaining) / D the cubic's swing stays below `remaining` (checked by a test), so it stays inside [start, old target, new target].
 */
function startSpeed(v: number, gap: number, toOldTarget: number, duration: number): number {
  if (v === 0 || duration <= 0) return 0;
  let max = maxStartSpeed(gap, duration);
  if (v * gap < 0) {
    const remaining = Math.max(0, toOldTarget * Math.sign(v));
    max = Math.min(max, Math.sqrt(12 * Math.abs(gap) * remaining) / duration);
  }
  return Math.sign(v) * Math.min(Math.abs(v), max);
}

/** One axis, one frame: keep, hold or start a transition, then the value at `now`. */
function stepAxis(o: Owner, f: AxisFrame): AxisState {
  const { prev, current, now, rank } = f;
  const changed = !prev || prev.owner !== o.owner || prev.refreeze === true;
  const order = o.claim?.priority ?? o.claim?.order ?? 0;
  // only a running transition carries a speed: after a cut, a hold, a pad drag or a shape, the head starts at rest
  const v = prev && prev.dur > 0 && now > prev.t ? prev.v : 0;
  const rev = o.claim?.rev;
  const fresh: AxisState = { owner: o.owner, layer: o.layer, rank, order, value: current, target: current, t: now, v, from: current, t0: now, dur: 0, v0: 0, held: current, ...(rev === undefined ? {} : { rev }) };
  let s: AxisState;
  let cut = false;
  if (o.target === undefined) {
    // lock, hold, or a claim that cannot place the head: frozen where it was on the first held frame — also when the
    // same owner stops placing it (a target or a named position deleted while a look follows it), never an old `held`
    const entering = changed || prev.frozen !== true || (o.error !== undefined && prev.error === undefined);
    s = entering ? { ...fresh, error: o.error, frozen: true } : { ...prev, layer: o.layer, rank, order, error: o.error };
    // a lock frozen by the runtime (T26 `held`): there, whatever was sent (a restart under the lock sends it back there)
    if (o.held !== undefined) s.held = o.held;
    s.value = s.held;
  } else {
    // the same owner whose base was readjusted (a named position saved again, T32, decision P1): glide there too
    const readjusted = !changed && prev.rev !== rev;
    if (changed || prev.frozen === true || readjusted) {
      // a new owner (or a claim back in reach, or placing again): glide from what was really sent, at the speed it had
      const releasing = prev !== undefined && (prev.rank < rank || (prev.rank === rank && order < prev.order));
      const fade = o.claim && !releasing && !readjusted && !f.late ? (o.claim.fade ?? f.moveFade) : f.moveFade;
      // a lock lifted (T26) is never a jump: at least UNLOCK_MIN_MS, unless the axis is set to cut (T5 tracks); the pad
      // taking a head over under a soft lock is no release, it stays direct
      const ms = motionDurationMs(fade, f.bpm);
      const dur = f.cut ? 0 : releasing && prev.layer === "lock" ? Math.max(UNLOCK_MIN_MS, ms) : ms;
      const v0 = startSpeed(v, o.target - current, prev ? prev.target - current : 0, dur);
      // a moving head keeps its pace: its curve starts when the position it leaves from was sent
      const t0 = v0 !== 0 && prev && now - prev.t <= MAX_FRAME_GAP ? prev.t : now;
      s = { ...fresh, t0, dur, v0 };
      cut = dur === 0;
    } else s = { ...prev, layer: o.layer, rank, order };
    const arrived = s.dur <= 0 || now - s.t0 >= s.dur;
    const curve: Hermite = { from: s.from, to: o.target, start: s.t0, duration: s.dur, v0: s.v0 };
    s.value = arrived ? o.target : clamp01(hermiteAt(curve, now));
    s.v = arrived || cut ? 0 : hermiteSpeed(curve, now);
    s.target = o.target;
    if (arrived) s.dur = 0;
  }
  if (o.target === undefined) {
    s.v = 0;
    s.target = s.held;
  }
  s.t = now;
  return s;
}

/**
 * Resolve every head for one frame. Returns the positions to send, the status per head (why it is
 * there), and the next state. Never mutates `state`.
 */
export function resolveMotion(input: MotionInput, state: MotionState): MotionResult {
  const now = Number.isFinite(input.now) ? input.now : (state.now ?? 0);
  const { ctx } = input;
  const moveFade = input.settings?.moveFade ?? DEFAULT_MOVE_FADE;
  const positions = new Map<string, Position>();
  const status = new Map<string, HeadStatus>();
  const nextHeads = new Map<string, HeadState>();

  for (const head of input.heads) {
    const prevHead = state.heads.get(head);
    const claimed = new Set(input.claims.filter((c) => c.heads.includes(head)).map(claimKey));
    const released = (prevHead?.released ?? []).filter((k) => claimed.has(k));
    const ranked = contenders(input.claims, head, new Set(released));
    const lock = input.lock?.(head) ?? "off";
    const held = lock === "off" ? undefined : input.heldOf?.(head);
    const rest = restOf(input.settings, head);
    const sent = input.sent?.get(head);
    const evaluated = new Map<MotionClaim, Evaluated>();
    const evalOf = (c: MotionClaim) => {
      let e = evaluated.get(c);
      if (!e) evaluated.set(c, (e = evaluate(c, head, ctx)));
      return e;
    };

    const holding = { ...(prevHead?.holding ?? NO_HOLD) };
    const next: HeadState = { released, holding };
    const winners = new Set<MotionClaim>();
    const axisStatus = {} as Record<Axis, AxisStatus>;
    const pos = {} as Position;

    for (const axis of AXES) {
      const prev = prevHead?.[axis];
      const w = winnerOf(ranked, axis, lock);
      if (w && w !== "lock") {
        winners.add(w);
        // a still look (V3) holds where the head is: it does not end a Panic hold, which takes over again once it stops
        if (w.base?.kind !== "hold") holding[axis] = false;
      }
      const o = ownerOf(w, axis, holding[axis], rest, evalOf, held);
      const sentAxis = sent?.[axis];
      const current = finite(sentAxis) ? clamp01(sentAxis) : (prev?.value ?? rest[axis]);
      const cut = input.axisMode?.(head, axis) === "cut";
      const s = stepAxis(o, { prev, current, now, rank: rankOf(o.layer, lock), moveFade, bpm: input.bpm, cut, late: o.claim?.late?.includes(head) === true });
      next[axis] = s;
      pos[axis] = s.value;
      const moving = s.dur > 0 && s.value !== o.target;
      const stack = layerStack(ranked, axis, lock, holding[axis]);
      axisStatus[axis] = {
        layer: o.layer,
        layers: stack.layers,
        claims: stack.claims,
        owner: o.claim?.owner ?? null,
        position: s.value,
        moving,
        ...((o.claim?.shape && o.claim.shape.move.shape !== "fixe") || o.claim?.animated ? { animated: true as const } : {}),
        ...(moving ? { from: s.from, remainingMs: Math.max(0, s.t0 + s.dur - now) } : {}),
        ...(o.target === undefined ? {} : { target: o.target }),
        ...(o.error === undefined ? {} : { error: o.error }),
      };
    }

    const winning = new Set([...winners].map((c) => c.owner));
    const masked = [...new Set(ranked.filter(claimsAny).map((c) => c.owner))].filter((o) => !winning.has(o));
    positions.set(head, pos);
    status.set(head, { pan: axisStatus.pan, tilt: axisStatus.tilt, lock, masked, released: [...released] });
    nextHeads.set(head, next);
  }
  return { positions, status, next: { heads: nextHeads, now } };
}

export interface ReleaseOptions {
  /** Heads to release; absent: every head of the input. */
  heads?: readonly string[];
  /**
   * "top": only the strongest layer present among the targeted heads is released (« rendre la main »).
   * "all": every claim on each head is released (`position.home`). "hold": only Panic holds are released.
   */
  scope: "top" | "all" | "hold";
}

/** Claims a whole-head release may take off under its lock: none under hard, manual only under soft. */
function releasable(ranked: readonly MotionClaim[], lock: LockLevel): readonly MotionClaim[] {
  if (lock === "hard") return [];
  return lock === "soft" ? ranked.filter((c) => c.layer === "manual") : ranked;
}

interface TopAtAxis {
  rank: number;
  winner: MotionClaim | "lock" | undefined;
  holding: boolean;
}

/** The current owner on one axis, calculated from current claims so consecutive presses need no frame in between. */
function topAtAxis(input: Pick<MotionInput, "claims" | "lock">, head: string, axis: Axis, state: MotionState): TopAtAxis {
  const previous = state.heads.get(head);
  const lock = input.lock?.(head) ?? "off";
  const released = new Set(previous?.released ?? []);
  const winner = winnerOf(contenders(input.claims, head, released), axis, lock);
  const holding = winner === undefined && (previous?.holding[axis] ?? false);
  const layer: AxisLayer = winner === "lock" ? "lock" : winner ? winner.layer : holding ? "hold" : "rest";
  return { rank: rankOf(layer, lock), winner, holding };
}

/**
 * Release what holds heads: released claims are ignored until they stop claiming them (a relaunched look has a new
 * order and claims again). On a multi-head target, only heads whose top is the strongest layer present among the
 * unlocked axes of that target are released; the others keep their layer until a later press reaches it. On one head
 * too, the strongest layer across both axes goes first (pan manual, tilt look: the first press releases pan only).
 * A lock is never released here and is set aside when choosing that layer: hard locks release nothing, soft locks only
 * the manual layer above them. Only a selected hold layer lifts a Panic hold.
 */
export function releaseMotion(input: Pick<MotionInput, "heads" | "claims" | "lock">, state: MotionState, opts: ReleaseOptions): MotionState {
  const heads = new Map(state.heads);
  const targeted = opts.heads ?? input.heads;
  let strongest = OWNER_RANK.rest;
  if (opts.scope === "top") {
    // A locked axis (hard, or soft without a manual claim above it) is set aside: it never decides the strongest layer.
    for (const head of targeted) {
      for (const axis of AXES) {
        const top = topAtAxis(input, head, axis, state);
        if (top.winner !== "lock") strongest = Math.min(strongest, top.rank);
      }
    }
  }
  for (const head of targeted) {
    const prev = heads.get(head);
    const lock = input.lock?.(head) ?? "off";
    const released = new Set(prev?.released ?? []);
    const holding = { ...(prev?.holding ?? NO_HOLD) };
    if (opts.scope === "all") {
      for (const c of releasable(contenders(input.claims, head, released), lock)) released.add(claimKey(c));
      if (lock === "off") Object.assign(holding, NO_HOLD);
    } else if (opts.scope === "hold") {
      if (lock === "off") Object.assign(holding, NO_HOLD);
    } else {
      for (const axis of AXES) {
        const top = topAtAxis(input, head, axis, state);
        if (top.rank !== strongest) continue;
        if (top.winner && top.winner !== "lock") released.add(claimKey(top.winner));
        else if (top.holding && lock === "off") holding[axis] = false;
      }
    }
    heads.set(head, { ...prev, released: [...released], holding });
  }
  return { ...state, heads };
}

/**
 * Panic (R10): nothing moves by itself. Every claim present on these heads is released (a look still
 * fading out does not keep moving them) and every axis holds where it is until a new claim takes it:
 * a rescue snapshot, launched with a new order, glides in. Without one, the head never returns to
 * rest on its own. Locks stay as they are.
 *
 * A Panic again on a head already held freezes it anew, on the position sent then: what moved the
 * output since the first one (a channel forced from the DMX console, which the Panic releases) must
 * not send the head back to where it was first held.
 */
export function holdMotion(input: Pick<MotionInput, "claims">, state: MotionState, heads: readonly string[]): MotionState {
  const next = new Map(state.heads);
  for (const head of heads) {
    const prev = next.get(head);
    const released = new Set(prev?.released ?? []);
    for (const c of input.claims) if (c.heads.includes(head)) released.add(claimKey(c));
    const anew: Partial<Record<Axis, AxisState>> = {};
    for (const axis of AXES) {
      const a = prev?.[axis];
      if (a?.layer === "hold") anew[axis] = { ...a, refreeze: true };
    }
    next.set(head, { ...prev, ...anew, released: [...released], holding: { pan: true, tilt: true } });
  }
  return { ...state, heads: next };
}
