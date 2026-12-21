/**
 * Pure rules of a look that hands over to another (T59, docs/specs/engine-effects-timing.md, « Enchaînement de looks »):
 * which clock its cycles count, how long the hand-over takes, and what a write or a show check refuses or warns about.
 * No I/O and no time: the commands pass the steps count and the tempo. No message either (the web app imports this file as it
 * is): look-chain-messages.ts says the issues.
 */
import type { Every } from "../engine/player.js";
import type { Chain, Look } from "./model.js";

/** A hand-over sooner than this is allowed, but « Vérifier le show » and the editor warn about it. */
export const MIN_CHAIN_SECONDS = 0.5;

export type ChainClock = "steps" | "move";
export type ChainLook = Pick<Look, "id" | "then"> & { timing: Pick<Look["timing"], "every" | "order"> } & {
  move?: (Pick<NonNullable<Look["move"]>, "every" | "enabled"> & { at?: { path?: ChainPath | undefined } | undefined }) | undefined;
};
/** What a path says about its cycle: a stop is reached every `move.every`, or every step when the path follows the colour. */
export type ChainPath = { stops: readonly unknown[]; order?: ChainLook["timing"]["order"] | undefined; syncColorSteps?: boolean | undefined };

/** The move of a look, unless it is switched off. */
function activeMove(look: ChainLook) {
  return look.move && look.move.enabled !== false ? look.move : undefined;
}

/**
 * The clock a look counts its cycles on: the one it chose (`of`), else its steps when there are several, else its move,
 * else its steps (a single step still has a cycle, one `every`). `undefined`: it chose its move and has none.
 */
export function chainClock(look: ChainLook, stepCount: number): ChainClock | undefined {
  const after = look.then?.after;
  const chosen = after && "cycles" in after ? after.of : undefined;
  // a path that follows the colour steps moves on their clock: its cycle is the steps' one
  const move = activeMove(look);
  const follows = move?.at?.path?.syncColorSteps === true;
  if (chosen === "move") return move ? (follows ? "steps" : "move") : undefined;
  if (chosen === "steps") return "steps";
  if (stepCount > 1 || !move) return "steps";
  return follows ? "steps" : "move";
}

/** Units of the move's `every` in one move cycle: a path walks one stop per `every`, so a cycle is its whole tour; any other shape, one `every`. */
export function moveCycleUnits(look: ChainLook): number {
  const path = activeMove(look)?.at?.path;
  return path && !path.syncColorSteps ? stepCycleUnits(path.order, path.stops.length) : 1;
}

/** Units of `every` in one cycle of the steps: a loop is `n`, a ping-pong goes there and back, a random order has no real tour. */
export function stepCycleUnits(order: ChainLook["timing"]["order"] | undefined, stepCount: number): number {
  const n = Math.max(1, stepCount);
  return order === "pingpong" ? Math.max(1, 2 * n - 2) : n;
}

function everySeconds(every: Every, bpm: number): number {
  return "seconds" in every ? every.seconds : (every.beats * 60) / bpm;
}

/** Seconds of one cycle on `clock` at `bpm` (beats-based cadences follow it). */
export function cycleSeconds(look: ChainLook, stepCount: number, clock: ChainClock, bpm: number): number {
  if (clock === "move") return moveCycleUnits(look) * everySeconds(look.move?.every ?? { beats: 4 }, bpm);
  return stepCycleUnits(look.timing.order, stepCount) * everySeconds(look.timing.every, bpm);
}

/** How long the look plays before it hands over, at `bpm`; `undefined` when it has no hand-over or counts a clock it lacks. */
export function chainDelaySeconds(look: ChainLook, stepCount: number, bpm: number): number | undefined {
  const after = look.then?.after;
  if (!after) return undefined;
  if ("seconds" in after) return after.seconds;
  if ("beats" in after) return (after.beats * 60) / bpm;
  const clock = chainClock(look, stepCount);
  return clock && after.cycles * cycleSeconds(look, stepCount, clock, bpm);
}

/** Where a look's hand-over counts from: the clocks at the instant it was installed. */
export interface ChainClocks {
  ms: number;
  beats: number;
  /** Position in units of the steps' `every` / of the move's `every` (`LookPlayer.position`). */
  steps: number;
  move: number;
}

/**
 * Whether the look has played long enough to hand over: `origin` is read when it was installed, `now` at this frame.
 * A hand-over counted in cycles of a clock the look lacks never comes (the write rules and the show check refuse it).
 */
export function chainDue(look: ChainLook, stepCount: number, origin: ChainClocks, now: ChainClocks): boolean {
  const after = look.then?.after;
  if (!after) return false;
  if ("seconds" in after) return (now.ms - origin.ms) / 1000 >= after.seconds;
  if ("beats" in after) return now.beats - origin.beats >= after.beats;
  const clock = chainClock(look, stepCount);
  if (clock === "move") return now.move - origin.move >= after.cycles * moveCycleUnits(look);
  if (clock === "steps") return now.steps - origin.steps >= after.cycles * stepCycleUnits(look.timing.order, stepCount);
  return false;
}

/** The looks a chain goes through after `first`, in order, up to a look already seen (a ping-pong ends there) or a missing one. */
export function chainFollowers(first: Pick<Look, "id" | "then">, get: (id: string) => Pick<Look, "id" | "then"> | undefined, limit = 16): string[] {
  const seen = new Set([first.id]);
  const out: string[] = [];
  for (let next = first.then?.look; next !== undefined && out.length < limit && !seen.has(next);) {
    const look = get(next);
    if (!look) break;
    seen.add(next);
    out.push(next);
    next = look.then?.look;
  }
  return out;
}

export type ChainIssue =
  | { kind: "self"; look: string }
  | { kind: "missing"; look: string; target: string }
  | { kind: "no-move"; look: string };

/**
 * What a look about to be stored may not say. A next look that is gone since (deleted with force) but already named by the
 * stored look stays editable: « Vérifier le show » reports it.
 */
export function chainWriteIssue(known: (id: string) => boolean, look: ChainLook, stored?: { then?: Chain | undefined }): ChainIssue | undefined {
  const then = look.then;
  if (!then) return undefined;
  if (then.look === look.id) return { kind: "self", look: look.id };
  if (!known(then.look) && stored?.then?.look !== then.look) return { kind: "missing", look: look.id, target: then.look };
  if ("cycles" in then.after && then.after.of === "move" && !activeMove(look)) return { kind: "no-move", look: look.id };
  return undefined;
}
